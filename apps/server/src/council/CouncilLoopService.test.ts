import {
  CouncilSessionId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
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
import * as CouncilLoopService from "./CouncilLoopService.ts";
import * as CouncilStore from "./CouncilStore.ts";

const PROJECT_ID = ProjectId.make("proj-loop");
const HOST_THREAD_ID = ThreadId.make("thread-host");
const PLANNER = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
const REVIEWER = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const BUILDER = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const INSPECTOR = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };

function requireLoopError(
  err: CouncilLoopService.CouncilLoopServiceError,
): CouncilLoopService.CouncilLoopError {
  assert.strictEqual(err._tag, "CouncilLoopError");
  if (err._tag !== "CouncilLoopError") {
    throw err;
  }
  return err;
}

function makeFakeLoopRuntime(options?: {
  readonly baseRefError?: ThreadLaunchService.ThreadLaunchBaseRefError;
  readonly failTurn?: number;
  readonly failStatus?: OrchestrationV2Run["status"];
}) {
  const launchInputs: Array<ThreadLaunchService.ThreadLaunchInput> = [];
  const replyByRun = new Map<string, string>();
  const statusByRun = new Map<string, OrchestrationV2Run["status"]>();
  const turnLabels = [
    "1. Edit cache.ts\n2. Add test",
    "Check TTL edge case.",
    "Implemented cache and tests.",
    "Matches plan; no defects found.",
  ];
  let seq = 0;

  const makeRun = (
    id: RunId,
    threadId: ThreadId,
    userMessageId: MessageId,
    status: OrchestrationV2Run["status"],
  ) =>
    ({
      id,
      threadId,
      ordinal: seq,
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
      seq += 1;
      const runId = RunId.make(`run-loop-${seq}`);
      const threadId = input.threadId ?? ThreadId.make(`thread-loop-${seq}`);
      const messageId = input.initialMessage?.messageId ?? MessageId.make(`msg-${seq}`);
      replyByRun.set(runId, turnLabels[seq - 1] ?? `reply-${seq}`);
      statusByRun.set(
        runId,
        options?.failTurn === seq ? (options.failStatus ?? "failed") : "completed",
      );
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
      const runId = input.runId ?? RunId.make("run-loop-1");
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
      },
    ) => {
      const runId = filter?.messageRunIds?.[0];
      const text = runId === undefined ? "" : (replyByRun.get(runId) ?? "");
      return Effect.succeed({
        thread: {
          id: threadId,
          worktreePath: "/wt/loop-1",
          branch: "t3/loop-cache",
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
        turnItems: [],
        providerTurns: [],
      });
    }) as unknown as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const gitLayer = Layer.succeed(GitVcsDriver.GitVcsDriver, {
    execute: ((input: GitVcsDriver.ExecuteGitInput) => {
      if (input.operation === "council.loop.status") {
        return Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: " M src/cache.ts\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (input.operation === "council.loop.diffStat") {
        return Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: " src/cache.ts | 8 ++++++++\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      return Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: "diff --git a/src/cache.ts b/src/cache.ts\n+ttl()\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    }) as GitVcsDriver.GitVcsDriver["Service"]["execute"],
  } as unknown as GitVcsDriver.GitVcsDriver["Service"]);

  const layer = CouncilLoopService.layer.pipe(
    Layer.provideMerge(CouncilStore.layer),
    Layer.provide(Layer.mergeAll(launchLayer, managementLayer, gitLayer)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(Layer.merge(NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest)),
  );

  return { layer, launchInputs };
}

describe("CouncilLoopService", () => {
  it.effect(
    "runs plan -> review -> SHA-256 gated approval -> worktree build -> inspection -> final approval",
    () => {
      const fake = makeFakeLoopRuntime();
      return Effect.gen(function* () {
        const service = yield* CouncilLoopService.CouncilLoopService;
        const startInput = {
          sessionId: CouncilSessionId.make("loop-1"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Guarded cache",
          task: "Add TTL cache",
          plannerModelSelection: PLANNER,
          reviewerModelSelection: REVIEWER,
          runtimeMode: "auto" as const,
        };

        const started = yield* service.start(startInput);
        assert.strictEqual(started.session.status, "waiting_approval");
        assert.strictEqual(started.planSha256.length, 64);
        assert.strictEqual(started.planReview, "Check TTL edge case.");
        assert.strictEqual(fake.launchInputs.length, 2);
        assert.strictEqual(fake.launchInputs[0]?.runtimeMode, "auto");
        assert.strictEqual(fake.launchInputs[1]?.runtimeMode, "auto");
        const hostParticipant = started.snapshot.participants.find((p) => p.role === "host");
        assert.strictEqual(hostParticipant?.status, "completed");
        assert.strictEqual(hostParticipant?.threadId, fake.launchInputs[0]?.threadId);
        assert.notStrictEqual(hostParticipant?.threadId, HOST_THREAD_ID);

        const replayedStart = yield* service.start(startInput);
        assert.strictEqual(replayedStart.planSha256, started.planSha256);
        assert.strictEqual(fake.launchInputs.length, 2);

        const wrongGate = requireLoopError(
          yield* Effect.flip(
            service.resolve({
              sessionId: CouncilSessionId.make("loop-1"),
              decision: "approve",
              inspectionSha256: "0".repeat(64),
            }),
          ),
        );
        assert.strictEqual(wrongGate.reason, "wrong_approval_gate");

        const wrongPlanHash = requireLoopError(
          yield* Effect.flip(
            service.approvePlan({
              sessionId: CouncilSessionId.make("loop-1"),
              decision: "approve",
              planSha256: "f".repeat(64),
              baseRef: "main",
              builderModelSelection: BUILDER,
              inspectorModelSelection: INSPECTOR,
            }),
          ),
        );
        assert.strictEqual(wrongPlanHash.reason, "plan_hash_mismatch");
        assert.strictEqual(fake.launchInputs.length, 2);

        const built = yield* service.approvePlan({
          sessionId: CouncilSessionId.make("loop-1"),
          decision: "approve",
          planSha256: started.planSha256.toUpperCase(),
          baseRef: "main",
          branch: "feat/ttl-cache",
          builderModelSelection: BUILDER,
          inspectorModelSelection: INSPECTOR,
          runtimeMode: "auto",
        });
        assert.strictEqual(built.decision, "approve");
        if (built.decision !== "approve") return;
        assert.strictEqual(built.session.status, "waiting_approval");
        assert.strictEqual(built.inspectionSha256.length, 64);
        assert.strictEqual(built.diffSummary?.changedFileCount, 1);
        assert.strictEqual(fake.launchInputs.length, 4);
        assert.strictEqual(fake.launchInputs[2]?.runtimeMode, "auto");
        assert.strictEqual(fake.launchInputs[3]?.runtimeMode, "auto");
        assert.deepStrictEqual(fake.launchInputs[2]?.workspaceStrategy, {
          type: "worktree",
          baseRef: "main",
          branch: "feat/ttl-cache",
        });
        assert.deepStrictEqual(fake.launchInputs[3]?.workspaceStrategy, { type: "root" });

        const replayedApprove = yield* service.approvePlan({
          sessionId: CouncilSessionId.make("loop-1"),
          decision: "approve",
          planSha256: started.planSha256,
          baseRef: "main",
          builderModelSelection: BUILDER,
          inspectorModelSelection: INSPECTOR,
        });
        assert.strictEqual(replayedApprove.decision, "approve");
        assert.strictEqual(fake.launchInputs.length, 4);

        const wrongInspectHash = requireLoopError(
          yield* Effect.flip(
            service.resolve({
              sessionId: CouncilSessionId.make("loop-1"),
              decision: "approve",
              inspectionSha256: "1".repeat(64),
            }),
          ),
        );
        assert.strictEqual(wrongInspectHash.reason, "inspection_hash_mismatch");

        const resolved = yield* service.resolve({
          sessionId: CouncilSessionId.make("loop-1"),
          decision: "approve",
          inspectionSha256: built.inspectionSha256,
          note: "Ship it.",
        });
        assert.strictEqual(resolved.session.status, "completed");
        assert.strictEqual(resolved.inspectionSha256, built.inspectionSha256);

        const replayedResolve = yield* service.resolve({
          sessionId: CouncilSessionId.make("loop-1"),
          decision: "approve",
          inspectionSha256: built.inspectionSha256,
        });
        assert.strictEqual(replayedResolve.session.status, "completed");
      }).pipe(Effect.provide(Layer.fresh(fake.layer)));
    },
  );

  it.effect("allows rejecting at plan gate and rejecting at final inspection gate", () => {
    const planRejectFake = makeFakeLoopRuntime();
    const finalRejectFake = makeFakeLoopRuntime();
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* CouncilLoopService.CouncilLoopService;
        yield* service.start({
          sessionId: CouncilSessionId.make("loop-rej-plan"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Reject plan",
          task: "Rewrite scheduler",
          plannerModelSelection: PLANNER,
          reviewerModelSelection: REVIEWER,
        });
        const rejected = yield* service.approvePlan({
          sessionId: CouncilSessionId.make("loop-rej-plan"),
          decision: "reject",
          note: "Too risky.",
        });
        assert.strictEqual(rejected.session.status, "cancelled");
        assert.strictEqual(planRejectFake.launchInputs.length, 2);
      }).pipe(Effect.provide(Layer.fresh(planRejectFake.layer)));

      yield* Effect.gen(function* () {
        const service = yield* CouncilLoopService.CouncilLoopService;
        const started = yield* service.start({
          sessionId: CouncilSessionId.make("loop-rej-final"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Reject final",
          task: "Update parser",
          plannerModelSelection: PLANNER,
          reviewerModelSelection: REVIEWER,
        });
        const built = yield* service.approvePlan({
          sessionId: CouncilSessionId.make("loop-rej-final"),
          decision: "approve",
          planSha256: started.planSha256,
          baseRef: "main",
          builderModelSelection: BUILDER,
          inspectorModelSelection: INSPECTOR,
        });
        assert.strictEqual(built.decision, "approve");
        if (built.decision !== "approve") return;
        const rejected = yield* service.resolve({
          sessionId: CouncilSessionId.make("loop-rej-final"),
          decision: "reject",
          inspectionSha256: built.inspectionSha256,
          note: "Needs more tests.",
        });
        assert.strictEqual(rejected.session.status, "cancelled");
      }).pipe(Effect.provide(Layer.fresh(finalRejectFake.layer)));
    });
  });

  it.effect("marks session failed on invalid worktree base or mid-loop failure", () => {
    const badBase = makeFakeLoopRuntime({
      baseRefError: new ThreadLaunchService.ThreadLaunchBaseRefError({
        projectId: PROJECT_ID,
        projectTitle: "Demo",
        workspaceRoot: "/repo",
        baseRef: "bad",
      }),
    });
    const failedInspect = makeFakeLoopRuntime({ failTurn: 4, failStatus: "failed" });
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* CouncilLoopService.CouncilLoopService;
        const store = yield* CouncilStore.CouncilStore;
        const started = yield* service.start({
          sessionId: CouncilSessionId.make("loop-bad-base"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Bad base",
          task: "Do work",
          plannerModelSelection: PLANNER,
          reviewerModelSelection: REVIEWER,
        });
        const err = requireLoopError(
          yield* Effect.flip(
            service.approvePlan({
              sessionId: CouncilSessionId.make("loop-bad-base"),
              decision: "approve",
              planSha256: started.planSha256,
              baseRef: "bad",
              builderModelSelection: BUILDER,
              inspectorModelSelection: INSPECTOR,
            }),
          ),
        );
        assert.strictEqual(err.reason, "invalid_worktree_base");
        assert.strictEqual(
          (yield* store.getSession(CouncilSessionId.make("loop-bad-base"))).status,
          "failed",
        );
      }).pipe(Effect.provide(Layer.fresh(badBase.layer)));

      yield* Effect.gen(function* () {
        const service = yield* CouncilLoopService.CouncilLoopService;
        const store = yield* CouncilStore.CouncilStore;
        const started = yield* service.start({
          sessionId: CouncilSessionId.make("loop-fail-inspect"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Fail inspect",
          task: "Do work",
          plannerModelSelection: PLANNER,
          reviewerModelSelection: REVIEWER,
        });
        const err = requireLoopError(
          yield* Effect.flip(
            service.approvePlan({
              sessionId: CouncilSessionId.make("loop-fail-inspect"),
              decision: "approve",
              planSha256: started.planSha256,
              baseRef: "main",
              builderModelSelection: BUILDER,
              inspectorModelSelection: INSPECTOR,
            }),
          ),
        );
        assert.strictEqual(err.reason, "turn_failed");
        assert.strictEqual(
          (yield* store.getSession(CouncilSessionId.make("loop-fail-inspect"))).status,
          "failed",
        );
      }).pipe(Effect.provide(Layer.fresh(failedInspect.layer)));
    });
  });
});
