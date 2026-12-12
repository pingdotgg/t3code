import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type LaunchFenceHold,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { repointLauncher } from "../cli/update.ts";
import {
  pinnedRuntimePaths,
  pointServicePathAtRuntime,
  posixLauncherScript,
  readPosixLauncherTarget,
} from "../cloud/pinnedRuntime.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import * as GitManager from "../git/GitManager.ts";
import * as CheckpointRollbackService from "../orchestration-v2/CheckpointRollbackService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../orchestration-v2/ProviderTurnStartService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSettlementService from "../orchestration-v2/ThreadSettlementService.ts";
import * as ThreadTitleRegenerationService from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { step, workflow, type WorkflowDefinition } from "../workflows/workflow.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as ActivationGuard from "./ActivationGuard.ts";
import * as LaunchFence from "./LaunchFence.ts";
import closedRecord from "./testdata/records/closed.json" with { type: "json" };

type HeldState = "closed" | "stale" | "unreadable";
const heldStates = [
  { state: "closed" },
  { state: "stale" },
  { state: "unreadable" },
] as const satisfies ReadonlyArray<{ state: HeldState }>;

const account = "upstream-paths";

/** A fence directory outside any RuCode home, written the way `dp fence` writes it. */
const realFence = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "rucode-upstream-fence-" });
  const file = path.join(dir, `${account}.json`);
  const live = yield* LaunchFence.make({ dir, account, enforced: true });
  const reads = yield* Queue.unbounded<LaunchFenceHold | null>();
  const fence: LaunchFence.LaunchFenceValue = {
    enforced: true,
    read: Effect.tap(live.read, (hold) => Queue.offer(reads, hold)),
  };
  const close = (state: HeldState) =>
    fs.writeFileString(
      file,
      state === "unreadable"
        ? "{"
        : JSON.stringify({
            ...closedRecord,
            account,
            closed_at: "1970-01-01T00:00:00Z",
            renewed_at: "1970-01-01T00:00:00Z",
            expires_at: state === "stale" ? "1970-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
          }),
    );
  return { dir, fence, reads, close, release: fs.remove(file) };
});

const once = { retry: { times: 0 } } as const;

const workflowHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "rucode-fence-workflows-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );
  /** One database file, so a second boot is the same server after a restart. */
  return <A, E>(
    fence: LaunchFence.LaunchFenceValue,
    registered: ReadonlyArray<WorkflowDefinition>,
    use: Effect.Effect<A, E, Workflows.Workflows>,
    store?: typeof WorkflowStore.layer,
  ) =>
    Effect.raceFirst(
      Effect.scoped(
        Effect.provide(
          use,
          WorkflowEngine.layer(registered, store).pipe(
            Layer.provide(Layer.mock(WorkflowAgents)({})),
            Layer.provide(Layer.succeed(LaunchFence.LaunchFence, fence)),
            Layer.provide(database),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      ),
      // The engine polls and backs off on the clock, so time runs while a server is up.
      Effect.forever(TestClock.adjust("1 second")),
    );
});

it.layer(NodeServices.layer)("workflow resume", (it) => {
  it.effect.each(heldStates)(
    "a start cut off before the engine got it stays unrun after a restart while the fence is $state, and runs once after release",
    ({ state }) =>
      Effect.gen(function* () {
        const { fence, close, release } = yield* realFence;
        const boot = yield* workflowHarness;
        const ran = yield* Ref.make(0);
        const definition = workflow(
          "fenced-start",
          { version: 1, payload: Schema.Struct({}) },
          () =>
            step(
              "work",
              { returns: Schema.Number, ...once },
              Ref.updateAndGet(ran, (count) => count + 1),
            ),
        );
        let cutOff = true;
        const store = Layer.effect(
          WorkflowStore.WorkflowStore,
          Effect.map(WorkflowStore.make, (real) => ({
            ...real,
            runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
              Effect.tap(real.runStarted(run), () => {
                if (!cutOff) return Effect.void;
                cutOff = false;
                return Effect.die("the server stopped before dispatch");
              }),
          })),
        );
        yield* close(state);
        yield* boot(
          fence,
          [definition],
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* Effect.exit(
              workflows.start("fenced-start", {}, { idempotencyKey: "fenced-start" }),
            );
          }),
          store,
        );

        yield* boot(
          fence,
          [definition],
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const [cut] = yield* workflows.list();
            assert.isDefined(cut);
            yield* workflows.sweep;
            // Several automatic sweeps go by while the fence stays held.
            yield* Effect.sleep("1 minute");
            yield* workflows.sweep;
            const held = yield* workflows.get(cut!.runId);
            expect(held.run.status).toBe("running");
            expect(held.steps).toEqual([]);
            expect(yield* Ref.get(ran)).toBe(0);

            yield* release;
            yield* workflows.sweep;
            const done = yield* workflows.waitFor(cut!.runId, (run) => run.status === "completed");
            expect(done.status).toBe("completed");
            expect(yield* Ref.get(ran)).toBe(1);
          }),
          store,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a paused run whose rest is over is not resumed while the fence is closed, and resumes after release",
    () =>
      Effect.gen(function* () {
        const { fence, close, release } = yield* realFence;
        const boot = yield* workflowHarness;
        const failures = yield* Ref.make(1);
        const ran = yield* Ref.make(0);
        const definition = workflow(
          "fenced-pause",
          { version: 1, payload: Schema.Struct({}), resumeAfter: ["1 minute"] },
          () =>
            step(
              "work",
              { returns: Schema.Number, ...once },
              Effect.flatMap(
                Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                (left) =>
                  left > 0
                    ? Effect.fail("the dependency is down")
                    : Ref.updateAndGet(ran, (count) => count + 1),
              ),
            ),
        );
        yield* boot(
          fence,
          [definition],
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const { runId } = yield* workflows.start(
              "fenced-pause",
              {},
              { idempotencyKey: "fenced-pause" },
            );
            const paused = yield* workflows.waitFor(runId, (run) => run.status === "paused");
            expect(paused.resumesAt).not.toBeNull();

            yield* close("closed");
            yield* Effect.sleep("3 minutes");
            yield* workflows.sweep;
            expect((yield* workflows.get(runId)).run.status).toBe("paused");
            expect(yield* Ref.get(ran)).toBe(0);

            yield* release;
            yield* workflows.sweep;
            yield* workflows.waitFor(runId, (run) => run.status === "completed");
            expect(yield* Ref.get(ran)).toBe(1);
          }),
        );
      }).pipe(Effect.scoped),
  );
});

const settledAt = DateTime.makeUnsafe("2026-08-28T12:00:00.000Z");
const worktreePath = "/worktrees/fenced";
const project: OrchestrationProjectShell = {
  id: ProjectId.make("project:fenced-settle"),
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-28T12:00:00.000Z",
};
const settledThreadId = ThreadId.make("thread:fenced-settle");
const settledThread: OrchestrationV2AppThread = {
  createdBy: "user",
  creationSource: "web",
  id: settledThreadId,
  projectId: project.id,
  title: "Settled",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: settledThreadId },
  forkedFrom: null,
  createdAt: settledAt,
  updatedAt: settledAt,
  archivedAt: null,
  settledOverride: "settled",
  settledAt,
  lastVisitedAt: null,
  deletedAt: null,
};

const settlementLayer = (input: {
  readonly fence: LaunchFence.LaunchFenceValue;
  readonly scriptRuns: Queue.Queue<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>;
  readonly events: Queue.Queue<OrchestrationV2DomainEvent>;
}) =>
  Layer.effect(
    ThreadSettlementService.ThreadSettlementServiceV2,
    ThreadSettlementService.make,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        PendingSettleScripts.layer,
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadsWithPullRequests: () => Effect.succeed([]),
          getSettlementCandidates: () => Effect.succeed([]),
          getThread: (threadId) =>
            threadId === settledThreadId
              ? Effect.succeed(settledThread)
              : Effect.die(`Unexpected thread read: ${threadId}`),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(input.events),
          dispatch: (command) => Effect.die(`Unexpected command: ${command.type}`),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          closeOnSettle: () => Effect.void,
          hasActiveSubprocess: () => Effect.succeed(false),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: (run) =>
            Queue.offer(input.scriptRuns, run).pipe(Effect.as({ status: "no-script" } as const)),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: () => Effect.succeed(null),
          invalidateStatus: () => Effect.void,
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          subscribeMerges: Effect.succeed(Stream.never),
          subscribeRefreshes: Stream.never,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(null),
        }),
        ServerSettings.layerTest(),
        Layer.succeed(ServerActivation.ServerActivation, Effect.void),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({ exists: (path) => Effect.succeed(path === worktreePath) }),
        Path.layer,
        Layer.succeed(LaunchFence.LaunchFence, input.fence),
      ),
    ),
  );

/** Whichever comes first: the script's fence check, or the script itself starting. */
const firstOf = (
  reads: Queue.Queue<LaunchFenceHold | null>,
  scriptRuns: Queue.Queue<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>,
) =>
  Effect.raceFirst(
    Effect.map(Queue.take(reads), (hold) => ({ read: hold })),
    Effect.map(Queue.take(scriptRuns), (run) => ({ ran: run.threadId })),
  );

// Fresh, so it reads the table as a restarted server would instead of reusing the running one.
const unstartedSettleScripts = Effect.map(
  Effect.provide(
    Effect.service(PendingSettleScripts.PendingSettleScripts),
    Layer.fresh(PendingSettleScripts.layer),
  ),
  (pending) => pending.unstarted.map((script) => script.threadId),
);

it.layer(NodeServices.layer)("settle scripts", (it) => {
  it.effect.each(heldStates)(
    "a settle script queued before a restart stays queued while the fence is $state, and runs once after release",
    ({ state }) =>
      Effect.gen(function* () {
        const { fence, reads, close, release } = yield* realFence;
        yield* close(state);
        // What the stopped server left behind: a settlement whose script never reached a shell.
        yield* Effect.provide(
          Effect.flatMap(Effect.service(PendingSettleScripts.PendingSettleScripts), (pending) =>
            pending.enqueue(settledThreadId, settledAt),
          ),
          PendingSettleScripts.layer,
        );
        const scriptRuns =
          yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* service.start();
          expect(yield* firstOf(reads, scriptRuns)).toMatchObject({ read: { state } });
          yield* TestClock.adjust("5 seconds");
          expect(yield* Queue.take(reads)).toMatchObject({ state });
          expect(yield* Queue.size(scriptRuns)).toBe(0);
          expect((yield* PendingSettleScripts.PendingSettleScripts).has(settledThreadId)).toBe(
            true,
          );
          expect(yield* unstartedSettleScripts).toEqual([settledThreadId]);

          yield* release;
          yield* TestClock.adjust("5 seconds");
          expect(yield* Queue.take(scriptRuns)).toMatchObject({
            threadId: settledThreadId,
            worktreePath,
            trigger: "settle",
          });
          yield* TestClock.adjust("1 minute");
          expect(yield* Queue.size(scriptRuns)).toBe(0);
        }).pipe(Effect.provide(settlementLayer({ fence, scriptRuns, events })));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
  );

  it.effect(
    "a thread settled while the fence is closed holds its settle script until release",
    () =>
      Effect.gen(function* () {
        const { fence, reads, close, release } = yield* realFence;
        yield* close("closed");
        const scriptRuns =
          yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* service.start();
          yield* Queue.offer(events, {
            type: "thread.settled",
            id: EventId.make("event:settled:fenced"),
            threadId: settledThreadId,
            occurredAt: settledAt,
            payload: settledThread,
          });
          expect(yield* firstOf(reads, scriptRuns)).toMatchObject({ read: { state: "closed" } });
          yield* TestClock.adjust("5 seconds");
          expect(yield* Queue.take(reads)).toMatchObject({ state: "closed" });
          expect(yield* Queue.size(scriptRuns)).toBe(0);
          expect(yield* unstartedSettleScripts).toEqual([settledThreadId]);

          yield* release;
          yield* TestClock.adjust("5 seconds");
          expect((yield* Queue.take(scriptRuns)).threadId).toBe(settledThreadId);
        }).pipe(Effect.provide(settlementLayer({ fence, scriptRuns, events })));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
  );
});

const runId = RunId.make("run:fenced-recovery");
const recoveryThreadId = ThreadId.make("thread:fenced-recovery");
const providerSessionId = ProviderSessionId.make("session:fenced-recovery");
const providerThreadId = ProviderThreadId.make("provider-thread:fenced-recovery");
const providerTurnId = ProviderTurnId.make("provider-turn:fenced-recovery");
const attemptId = RunAttemptId.make("attempt:fenced-recovery");

const workerLayer = (fence: LaunchFence.LaunchFenceValue, calls: Array<string>) => {
  const record = (call: string) => Effect.sync(() => void calls.push(call));
  const time = DateTime.makeUnsafe(0);
  const providerInstanceId = ProviderInstanceId.make("codex");
  const source: OrchestrationV2Run = {
    id: runId,
    threadId: recoveryThreadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "model" },
    providerThreadId,
    userMessageId: MessageId.make("message:fenced-recovery"),
    rootNodeId: null,
    activeAttemptId: attemptId,
    status: "cancelled",
    requestedAt: time,
    startedAt: time,
    completedAt: time,
    checkpointId: null,
    contextHandoffId: null,
  };
  const projection = {
    thread: {
      id: recoveryThreadId,
      projectId: ProjectId.make("project:fenced-recovery"),
      providerInstanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
    },
    runs: [source],
    messages: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
    attempts: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({
          start: ({ runId }) => record(`start:${runId}`),
          failStartingRun: ({ runId }) => record(`fail:${runId}`),
        }),
        Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
          interruptAndAwaitTerminal: ({ providerTurnId }) => record(`interrupt:${providerTurnId}`),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          detach: ({ providerSessionId }) => record(`detach:${providerSessionId}`),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: (command) =>
            record(
              command.type === "message.dispatch"
                ? `continue:${command.restartContinuationOfRunId}`
                : command.type,
            ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
          recoverDelegatedTask: (_threadId, input) => record(`recover:${input?.sourceRunId}`),
        }),
        Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
        Layer.mock(RunFinalizationService.RunFinalizationService)({}),
        Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      ),
    ),
  );
  const outbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
  return EffectWorker.layerWithOptions({ workerId: "upstream-paths", maxAttempts: 2 }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(executor, outbox, Layer.succeed(LaunchFence.LaunchFence, fence)),
    ),
  );
};

// These adapter paths run only inside a provider turn the worker starts after a restart.
const providerRecoveryPaths = [
  {
    path: "Codex child recovery on the restarted parent's next turn",
    request: { type: "provider-turn.start", runId },
    calls: [`start:${runId}`],
  },
  {
    path: "Antigravity session resume on the first turn after a runtime restart",
    request: {
      type: "provider-turn.restart",
      runId,
      providerSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      sessionTransition: { type: "detach" },
    },
    calls: [`interrupt:${providerTurnId}`, `detach:${providerSessionId}`, `start:${runId}`],
  },
  {
    path: "subagent revival through restart continuation",
    request: { type: "provider-runtime.continue", sourceRunId: runId },
    calls: [`continue:${runId}`, `recover:${runId}`],
  },
] as const;

it.layer(NodeServices.layer)("provider recovery after a restart", (it) => {
  it.effect.each(
    providerRecoveryPaths.flatMap((path) => heldStates.map(({ state }) => ({ ...path, state }))),
  )("$path is deferred while the fence is $state and runs once after release", (testCase) =>
    Effect.gen(function* () {
      const { fence, close, release } = yield* realFence;
      const calls: Array<string> = [];
      yield* close(testCase.state);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([
          {
            id: "boot-recovery",
            commandId: CommandId.make("command:boot-recovery"),
            threadId: recoveryThreadId,
            request: testCase.request,
          },
        ]);
        assert.isTrue(yield* worker.runOnce());
        const deferred = Option.getOrThrow(yield* outbox.get("boot-recovery"));
        assert.equal(deferred.status, "pending");
        assert.equal(deferred.attemptCount, 0);
        assert.deepEqual(calls, []);

        yield* TestClock.adjust(5_000);
        assert.isTrue(yield* worker.runOnce());
        assert.equal(Option.getOrThrow(yield* outbox.get("boot-recovery")).status, "pending");
        assert.deepEqual(calls, []);

        yield* release;
        yield* TestClock.adjust(5_000);
        assert.isTrue(yield* worker.runOnce());
        const completed = Option.getOrThrow(yield* outbox.get("boot-recovery"));
        assert.equal(completed.status, "succeeded");
        assert.equal(completed.attemptCount, 1);
        assert.deepEqual(calls, [...testCase.calls]);
      }).pipe(Effect.provide(workerLayer(fence, calls)));
    }).pipe(Effect.scoped),
  );
});

const launcherFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fenced = yield* realFence;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "rucode-fence-launchers-" });
  const baseDir = path.join(root, "home");
  const current = pinnedRuntimePaths(path, baseDir, "1.0.0", "linux");
  const target = pinnedRuntimePaths(path, baseDir, "2.0.0", "linux");
  for (const runtime of [current, target]) {
    yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
    yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n", { mode: 0o755 });
  }
  const launchers = [path.join(root, "bin/t3"), path.join(root, "custom/bin/t3")];
  for (const launcher of launchers) {
    yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
    yield* fs.writeFileString(launcher, posixLauncherScript(current.entryPath), { mode: 0o755 });
  }
  yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${launchers.join("\n")}\n`);
  const installBin = path.join(root, "empty-bin");
  yield* fs.makeDirectory(installBin);
  const repoint = repointLauncher({
    launchedAs: current.entryPath,
    baseDir,
    targetEntryPath: target.entryPath,
  }).pipe(
    Effect.provide(ActivationGuard.layerCli(() => Effect.die("no server is running"))),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.WorkingDirectory, root),
    Effect.provideService(HostProcess.Environment, {
      PATH: "",
      T3CODE_INSTALL_BIN_DIR: installBin,
      DP_FENCE_DIR: fenced.dir,
      DP_FENCE_ACCOUNT: account,
      T3CODE_LAUNCH_FENCE_ENFORCE: "true",
    }),
  );
  const targets = Effect.forEach(launchers, readPosixLauncherTarget);
  return { ...fenced, current, target, repoint, targets };
});

it.layer(NodeServices.layer)("t3 update launcher repointing", (it) => {
  it.effect.each([{ state: "open" }, { state: "stale" }, { state: "unreadable" }] as const)(
    "refuses to repoint any launcher of the old runtime when the fence is $state",
    ({ state }) =>
      Effect.gen(function* () {
        const { close, current, repoint, targets } = yield* launcherFixture;
        if (state !== "open") yield* close(state);
        const error = yield* repoint.pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "ActivationRefusedError", reason: state });
        expect(yield* targets).toEqual([current.entryPath, current.entryPath]);
      }).pipe(Effect.scoped),
  );

  it.effect("repoints every launcher of the old runtime under a closed fence", () =>
    Effect.gen(function* () {
      const { close, target, repoint, targets } = yield* launcherFixture;
      yield* close("closed");
      yield* repoint;
      expect(yield* targets).toEqual([target.entryPath, target.entryPath]);
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("service shell PATH at startup", (it) => {
  it.effect(
    "pointing agent shells at the running runtime rewrites only this process's PATH, so it activates nothing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { close } = yield* realFence;
        yield* close("closed");
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "rucode-fence-shell-path-" });
        const old = pinnedRuntimePaths(path, baseDir, "1.0.0", "linux");
        const running = pinnedRuntimePaths(path, baseDir, "1.1.0", "linux");
        const launcher = path.join(baseDir, "bin/t3");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(old.entryPath), { mode: 0o755 });
        const snapshot = Effect.map(fs.readDirectory(baseDir, { recursive: true }), (entries) =>
          entries.toSorted(),
        );
        const before = yield* snapshot;
        const environment: Record<string, string | undefined> = {
          [SERVICE_LAUNCHER_CONTEXT_ENV]: "{}",
          PATH: `${old.versionDir}:/usr/bin`,
        };

        yield* pointServicePathAtRuntime(baseDir, "1.1.0").pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, environment),
        );

        expect(environment.PATH).toBe(`${running.versionDir}:/usr/bin`);
        expect(yield* snapshot).toEqual(before);
        expect(yield* readPosixLauncherTarget(launcher)).toBe(old.entryPath);
      }).pipe(Effect.scoped),
  );
});
