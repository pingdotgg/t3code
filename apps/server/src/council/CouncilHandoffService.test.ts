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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CouncilHandoffService from "./CouncilHandoffService.ts";
import * as CouncilStore from "./CouncilStore.ts";

const PROJECT_ID = ProjectId.make("proj-ho");
const HOST_THREAD_ID = ThreadId.make("thread-host");
const BUILDER_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
};
const HOST_SELECTION = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};

function makeFakeHandoffRuntime(options?: {
  readonly baseRefError?: ThreadLaunchService.ThreadLaunchBaseRefError;
  readonly builderStatus?: OrchestrationV2Run["status"];
  readonly builderTimedOut?: boolean;
  readonly builderReply?: string;
  readonly builderError?: string;
  readonly reviewReply?: string;
  readonly reviewStatus?: OrchestrationV2Run["status"];
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly failBaseDiff?: boolean;
}) {
  const launchInputs: Array<ThreadLaunchService.ThreadLaunchInput> = [];
  const gitCalls: Array<GitVcsDriver.ExecuteGitInput> = [];
  const runByMessageId = new Map<string, { readonly runId: RunId; readonly isReview: boolean }>();
  let runSeq = 0;

  const makeRun = (
    id: RunId,
    threadId: ThreadId,
    userMessageId: MessageId,
    status: OrchestrationV2Run["status"],
  ) =>
    ({
      id,
      threadId,
      ordinal: runSeq,
      status,
      userMessageId,
      activeAttemptId: null,
    }) as unknown as OrchestrationV2Run;

  const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    checkWorktreeBase: ((_input: { readonly projectId: ProjectId }) =>
      options?.baseRefError === undefined
        ? Effect.void
        : Effect.fail(
            options.baseRefError,
          )) as ThreadLaunchService.ThreadLaunchService["Service"]["checkWorktreeBase"],
    launch: ((input: ThreadLaunchService.ThreadLaunchInput) => {
      launchInputs.push(input);
      runSeq += 1;
      const runId = RunId.make(`run-ho-${runSeq}`);
      const isReview = launchInputs.length > 1;
      const threadId = input.threadId ?? ThreadId.make(`thread-ho-${runSeq}`);
      const messageId = input.initialMessage?.messageId ?? MessageId.make(`msg-${runSeq}`);
      runByMessageId.set(runId, { runId, isReview });
      return Effect.succeed({
        threadId,
        resumed: false,
        projection: {
          threadId,
          runs: [makeRun(runId, threadId, messageId, "running")],
        } as unknown as OrchestrationV2ThreadProjection,
      });
    }) as ThreadLaunchService.ThreadLaunchService["Service"]["launch"],
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const managementLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    waitForThread: ((input: ThreadManagementService.ThreadManagementWaitInput) => {
      const info = input.runId === undefined ? undefined : runByMessageId.get(input.runId);
      const isReview = info?.isReview ?? false;
      if (!isReview && options?.builderTimedOut) {
        return Effect.succeed({ threadId: input.threadId, timedOut: true, run: null });
      }
      const status = isReview
        ? (options?.reviewStatus ?? "completed")
        : (options?.builderStatus ?? "completed");
      return Effect.succeed({
        threadId: input.threadId,
        timedOut: false,
        run: makeRun(
          input.runId ?? RunId.make("run-ho-1"),
          input.threadId,
          MessageId.make("ignored"),
          status,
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
      const isReview = runId === undefined ? false : (runByMessageId.get(runId)?.isReview ?? false);
      const text = isReview
        ? (options?.reviewReply ?? "Host model review: diff looks minimal and safe.")
        : (options?.builderReply ?? "Added retry guard and verified unit tests.");
      return Effect.succeed({
        thread: {
          id: threadId,
          worktreePath: options?.worktreePath === undefined ? "/wt/ho-1" : options.worktreePath,
          branch: options?.branch === undefined ? "t3/ho-retry" : options.branch,
        },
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
          filter?.turnItemTypes?.includes("error") && options?.builderError !== undefined
            ? [
                {
                  id: TurnItemId.make("item-err"),
                  type: "error" as const,
                  failure: { message: options.builderError },
                },
              ]
            : [],
        providerTurns: [],
      });
    }) as unknown as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const gitLayer = Layer.succeed(GitVcsDriver.GitVcsDriver, {
    execute: ((input: GitVcsDriver.ExecuteGitInput) => {
      gitCalls.push(input);
      if (input.operation === "council.handoff.status") {
        return Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: " M src/retry.ts\n?? src/retry.test.ts\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (input.operation === "council.handoff.diffStat") {
        if (options?.failBaseDiff && input.args.includes("origin/main")) {
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(128),
            stdout: "",
            stderr: "fatal: ambiguous argument 'origin/main'",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }
        return Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout:
            " src/retry.ts | 12 +++++++++---\n 1 file changed, 9 insertions(+), 3 deletions(-)\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      return Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: "diff --git a/src/retry.ts b/src/retry.ts\n+guard()\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    }) as GitVcsDriver.GitVcsDriver["Service"]["execute"],
  } as unknown as GitVcsDriver.GitVcsDriver["Service"]);

  const layer = CouncilHandoffService.layer.pipe(
    Layer.provideMerge(CouncilStore.layer),
    Layer.provide(Layer.mergeAll(launchLayer, managementLayer, gitLayer)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

  return { layer, launchInputs, gitCalls };
}

function requireHandoffError(
  err: CouncilHandoffService.CouncilHandoffServiceError,
): CouncilHandoffService.CouncilHandoffError {
  assert.strictEqual(err._tag, "CouncilHandoffError");
  if (err._tag !== "CouncilHandoffError") {
    throw err;
  }
  return err;
}

describe("CouncilHandoffService", () => {
  it.effect(
    "launches a builder in an isolated worktree, summarizes diff, waits for approval, replays, and approves",
    () => {
      const fake = makeFakeHandoffRuntime();
      return Effect.gen(function* () {
        const service = yield* CouncilHandoffService.CouncilHandoffService;
        const store = yield* CouncilStore.CouncilStore;

        const input = {
          sessionId: CouncilSessionId.make("ho-1"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Add retry guard",
          task: "Guard transient network retries",
          baseRef: "main",
          branch: "feat/retry-guard",
          startFromOrigin: true,
          builderModelSelection: BUILDER_SELECTION,
          hostParticipantId: CouncilParticipantId.make("ho-1:host"),
          builderParticipantId: CouncilParticipantId.make("ho-1:builder"),
          builderThreadId: ThreadId.make("thread-builder-1"),
        };

        const result = yield* service.run(input);
        assert.strictEqual(fake.launchInputs.length, 1);
        assert.deepStrictEqual(fake.launchInputs[0]?.workspaceStrategy, {
          type: "worktree",
          baseRef: "main",
          branch: "feat/retry-guard",
          startFromOrigin: true,
        });
        assert.strictEqual(result.session.status, "waiting_approval");
        assert.strictEqual(result.builder.status, "completed");
        assert.strictEqual(result.worktreePath, "/wt/ho-1");
        assert.strictEqual(result.branch, "t3/ho-retry");
        assert.strictEqual(result.diffSummary?.changedFileCount, 2);
        assert.strictEqual(result.diffSummary?.baseRef, "main");
        assert.include(result.reviewSummary, "Hand-off ready for human approval.");
        assert.include(result.reviewSummary, "- Base ref: `main`");
        assert.include(result.reviewSummary, "- Branch: `t3/ho-retry`");
        assert.include(result.reviewSummary, "- Worktree: `/wt/ho-1`");
        assert.include(result.reviewSummary, "```text\n");
        assert.include(result.reviewSummary, "Added retry guard and verified unit tests.");

        const replayed = yield* service.run(input);
        assert.strictEqual(fake.launchInputs.length, 1);
        assert.strictEqual(fake.gitCalls.length, 3);
        assert.strictEqual(replayed.session.status, "waiting_approval");
        assert.strictEqual(replayed.worktreePath, "/wt/ho-1");
        assert.strictEqual(replayed.diffSummary?.changedFileCount, 2);

        const resolved = yield* service.resolve({
          sessionId: CouncilSessionId.make("ho-1"),
          decision: "approve",
          note: "Verified locally, ready to merge.",
        });
        assert.strictEqual(resolved.session.status, "completed");
        assert.strictEqual(resolved.decision, "approve");

        const replayedResolve = yield* service.resolve({
          sessionId: CouncilSessionId.make("ho-1"),
          decision: "approve",
        });
        assert.strictEqual(replayedResolve.session.status, "completed");

        const rejectAfterApprove = requireHandoffError(
          yield* Effect.flip(
            service.resolve({
              sessionId: CouncilSessionId.make("ho-1"),
              decision: "reject",
            }),
          ),
        );
        assert.strictEqual(rejectAfterApprove.reason, "not_waiting_approval");

        const events = yield* store.listEvents(CouncilSessionId.make("ho-1"));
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
            "participant.status_changed",
            "message.created",
            "session.status_changed",
            "session.status_changed",
            "message.created",
          ],
        );
      }).pipe(Effect.provide(Layer.fresh(fake.layer)));
    },
  );

  it.effect(
    "supports optional host model review, HEAD diff fallback, and rejecting a waiting hand-off",
    () => {
      const fake = makeFakeHandoffRuntime({
        failBaseDiff: true,
        reviewReply: "Host model recommends approval after running tests.",
      });
      return Effect.gen(function* () {
        const service = yield* CouncilHandoffService.CouncilHandoffService;

        const result = yield* service.run({
          sessionId: CouncilSessionId.make("ho-review"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Reviewed hand-off",
          task: "Refactor parser",
          baseRef: "origin/main",
          builderModelSelection: BUILDER_SELECTION,
          hostModelSelection: HOST_SELECTION,
          runtimeMode: "auto",
        });
        assert.strictEqual(fake.launchInputs.length, 2);
        assert.strictEqual(fake.launchInputs[0]?.runtimeMode, "auto");
        assert.strictEqual(fake.launchInputs[1]?.runtimeMode, "auto");
        assert.deepStrictEqual(fake.launchInputs[1]?.workspaceStrategy, { type: "root" });
        assert.strictEqual(result.diffSummary?.baseRef, "HEAD");
        assert.strictEqual(
          result.reviewSummary,
          "Host model recommends approval after running tests.",
        );

        const rejected = yield* service.resolve({
          sessionId: CouncilSessionId.make("ho-review"),
          decision: "reject",
          note: "Needs tighter error handling.",
        });
        assert.strictEqual(rejected.session.status, "cancelled");
        assert.strictEqual(rejected.decision, "reject");
      }).pipe(Effect.provide(Layer.fresh(fake.layer)));
    },
  );

  it.effect("handles invalid base ref, builder failure, timeout, and cancellation cleanly", () => {
    const invalidBase = makeFakeHandoffRuntime({
      baseRefError: new ThreadLaunchService.ThreadLaunchBaseRefError({
        projectId: PROJECT_ID,
        projectTitle: "Demo",
        workspaceRoot: "/repo",
        baseRef: "missing-ref",
      }),
    });
    const failedBuilder = makeFakeHandoffRuntime({
      builderStatus: "failed",
      builderError: "tests failed",
    });
    const timedOutBuilder = makeFakeHandoffRuntime({ builderTimedOut: true });
    const cancelledBuilder = makeFakeHandoffRuntime({ builderStatus: "cancelled" });

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* CouncilHandoffService.CouncilHandoffService;
        const store = yield* CouncilStore.CouncilStore;
        const err = requireHandoffError(
          yield* Effect.flip(
            service.run({
              sessionId: CouncilSessionId.make("ho-bad-base"),
              projectId: PROJECT_ID,
              hostThreadId: HOST_THREAD_ID,
              title: "Bad base",
              task: "Edit file",
              baseRef: "missing-ref",
              builderModelSelection: BUILDER_SELECTION,
            }),
          ),
        );
        assert.strictEqual(err.reason, "invalid_worktree_base");
        assert.strictEqual(invalidBase.launchInputs.length, 0);
        assert.strictEqual(
          (yield* store.getSession(CouncilSessionId.make("ho-bad-base"))).status,
          "failed",
        );
      }).pipe(Effect.provide(Layer.fresh(invalidBase.layer)));

      yield* Effect.gen(function* () {
        const service = yield* CouncilHandoffService.CouncilHandoffService;
        const store = yield* CouncilStore.CouncilStore;
        const err = requireHandoffError(
          yield* Effect.flip(
            service.run({
              sessionId: CouncilSessionId.make("ho-fail"),
              projectId: PROJECT_ID,
              hostThreadId: HOST_THREAD_ID,
              title: "Fail",
              task: "Edit file",
              baseRef: "main",
              builderModelSelection: BUILDER_SELECTION,
            }),
          ),
        );
        assert.strictEqual(err.reason, "builder_failed");
        assert.strictEqual(
          (yield* store.getSession(CouncilSessionId.make("ho-fail"))).failureReason,
          "failed: tests failed",
        );
      }).pipe(Effect.provide(Layer.fresh(failedBuilder.layer)));

      yield* Effect.gen(function* () {
        const service = yield* CouncilHandoffService.CouncilHandoffService;
        const err = requireHandoffError(
          yield* Effect.flip(
            service.run({
              sessionId: CouncilSessionId.make("ho-timeout"),
              projectId: PROJECT_ID,
              hostThreadId: HOST_THREAD_ID,
              title: "Timeout",
              task: "Edit file",
              baseRef: "main",
              builderModelSelection: BUILDER_SELECTION,
              timeoutMs: 250,
            }),
          ),
        );
        assert.strictEqual(err.reason, "timed_out");
      }).pipe(Effect.provide(Layer.fresh(timedOutBuilder.layer)));

      yield* Effect.gen(function* () {
        const service = yield* CouncilHandoffService.CouncilHandoffService;
        const store = yield* CouncilStore.CouncilStore;
        const err = requireHandoffError(
          yield* Effect.flip(
            service.run({
              sessionId: CouncilSessionId.make("ho-cancel"),
              projectId: PROJECT_ID,
              hostThreadId: HOST_THREAD_ID,
              title: "Cancel",
              task: "Edit file",
              baseRef: "main",
              builderModelSelection: BUILDER_SELECTION,
              builderParticipantId: CouncilParticipantId.make("ho-cancel:builder"),
            }),
          ),
        );
        assert.strictEqual(err.reason, "builder_cancelled");
        assert.strictEqual(
          (yield* store.getParticipant(CouncilParticipantId.make("ho-cancel:builder"))).status,
          "cancelled",
        );
      }).pipe(Effect.provide(Layer.fresh(cancelledBuilder.layer)));
    });
  });

  it.effect("rejects resolving non-handoff sessions", () => {
    const fake = makeFakeHandoffRuntime();
    return Effect.gen(function* () {
      const service = yield* CouncilHandoffService.CouncilHandoffService;
      const store = yield* CouncilStore.CouncilStore;
      yield* store.createSession({
        sessionId: CouncilSessionId.make("ask-not-handoff"),
        projectId: PROJECT_ID,
        hostThreadId: HOST_THREAD_ID,
        mode: "ask",
        title: "Ask session",
      });
      const err = requireHandoffError(
        yield* Effect.flip(
          service.resolve({
            sessionId: CouncilSessionId.make("ask-not-handoff"),
            decision: "approve",
          }),
        ),
      );
      assert.strictEqual(err.reason, "invalid_mode");
    }).pipe(Effect.provide(Layer.fresh(fake.layer)));
  });
});
