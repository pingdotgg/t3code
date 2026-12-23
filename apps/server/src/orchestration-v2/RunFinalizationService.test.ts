import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeThread,
  makeTurnItem,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:finalization");
const runId = RunId.make("run:finalization");
const scopeId = CheckpointScopeId.make("scope:finalization");

const captureEffect = {
  id: "effect:finalization:capture",
  commandId: CommandId.make("command:finalization:capture"),
  threadId,
  request: { type: "checkpoint.capture" as const, runId, scopeId },
};

const startEffect = {
  id: "effect:finalization:start",
  commandId: CommandId.make("command:finalization:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const rollbackEffect = (restoreFiles: boolean | undefined) => ({
  id: `effect:finalization:rollback:${String(restoreFiles)}`,
  commandId: CommandId.make("command:finalization:rollback"),
  threadId,
  request: {
    type: "provider-thread.rollback" as const,
    ...(restoreFiles === undefined ? {} : { restoreFiles }),
    providerThreadId: ProviderThreadId.make("provider-thread:finalization"),
    checkpointId: CheckpointId.make("checkpoint:finalization"),
    scopeId,
  },
});

const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect(
  "blocks next-turn starts and file-restoring rollbacks during capture, but not conversation-only rollbacks",
  () =>
    Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;

      // Conversation-only rollback (restoreFiles: false) does not touch files, so it runs alongside capture.
      yield* queue.enqueue([captureEffect, rollbackEffect(false)]);
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        captureEffect.id,
      );
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-2" })).id,
        rollbackEffect(false).id,
      );
      yield* queue.succeed({ effectId: rollbackEffect(false).id, workerId: "slot-2" });

      // Next-turn start and file-restoring rollback stay blocked until capture succeeds.
      yield* queue.enqueue([startEffect, rollbackEffect(undefined)]);
      assert.isTrue(Option.isNone(yield* queue.claimNext({ workerId: "slot-3" })));

      yield* queue.succeed({ effectId: captureEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        startEffect.id,
      );
      yield* queue.succeed({ effectId: startEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        rollbackEffect(undefined).id,
      );
    }).pipe(Effect.provide(layerOutbox)),
);

const layerFinalize = (input: {
  readonly capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>;
  readonly refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"];
}) => {
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "run-finalization" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  // Fresh, or the instance the runtime built with the real capture would be reused.
  const finalization = Layer.fresh(RunFinalization.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        runtime,
        Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
          execute: () => input.capture,
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh: input.refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Layer.mergeAll(runtime, finalization);
};

const seedCheckpointScope = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("evt:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:finalization"),
          title: "Finalization",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo",
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      {
        id: EventId.make("evt:scope"),
        type: "checkpoint-scope.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId,
          nodeId: NodeId.make("node:finalization"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo",
          createdAt: now,
        },
      },
    ],
  });
});

it.effect(
  "completes finalization without waiting for the display refresh and swallows refresh errors",
  () => {
    const release = Deferred.makeUnsafe<void>();
    const refreshed = Deferred.makeUnsafe<void>();
    const layer = layerFinalize({
      capture: Effect.void,
      refresh: () =>
        Deferred.await(release).pipe(
          Effect.andThen(Deferred.succeed(refreshed, undefined)),
          Effect.andThen(
            Effect.fail(
              new RunFinalization.RunFinalizationRefreshError({
                cwd: "/repo",
                cause: "VCS process timed out",
              }),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointScope;
      const service = yield* RunFinalization.RunFinalizationService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const finalize = yield* service
        .finalize({ threadId, runId, scopeId }, threads.dispatch)
        .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 minute");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(finalize)),
        "finalization waited on the display refresh, blocking the thread's next turn",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(refreshed);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  {
    label: "discovers a new PR for the completed run's branch",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: true,
  },
  {
    label: "leaves the default branch's PR cache alone",
    refName: "main",
    isDefaultRef: true,
    threadBranch: "main",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh another thread's checkout",
    refName: "other",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh during a newer active run",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: RunId.make("newer-run"),
    expected: false,
  },
] as const)("$label", (scenario) =>
  Effect.sync(() => {
    assert.equal(
      RunFinalization.shouldRefreshPullRequestStatus({
        refName: scenario.refName,
        isDefaultRef: scenario.isDefaultRef,
        threadBranch: scenario.threadBranch,
        activeRunId: scenario.activeRunId,
        completedRunId: runId,
      }),
      scenario.expected,
    );
  }),
);

const layerObserverWithCheckout = (checkout: { readonly refName: string }) => {
  const vcsStatus = Layer.effect(
    VcsStatusBroadcaster.VcsStatusBroadcaster,
    Effect.map(VcsStatusBroadcaster.make, (real) =>
      VcsStatusBroadcaster.VcsStatusBroadcaster.of({
        ...real,
        refreshLocalStatus: () =>
          Effect.sync(() => ({
            isRepo: true,
            hasPrimaryRemote: true,
            isDefaultRef: checkout.refName === "main",
            refName: checkout.refName,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          })),
      }),
    ),
  ).pipe(
    Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
    Layer.provide(
      BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      ),
    ),
  );
  const pullRequests = Layer.unwrap(
    Effect.map(makePullRequestServiceHarness({ providers: [] }), (harness) => harness.layer),
  );
  return RunFinalization.layerObserver.pipe(
    Layer.provide(Layer.mergeAll(WorkspaceEntries.layer, vcsStatus, pullRequests)),
    Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "run-finalization-branch" })),
  );
};

it.live("moves only the project-folder thread whose own agent checked out the branch", () => {
  const checkout = { refName: "feature/a" };
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repo = yield* fs.makeTempDirectoryScoped();
    const git = yield* GitVcsDriver.GitVcsDriver;
    const run = (...args: ReadonlyArray<string>) =>
      git.execute({ operation: "test", cwd: repo, args });
    yield* run("init", "-b", "main");
    yield* run("config", "user.name", "Test");
    yield* run("config", "user.email", "test@example.invalid");
    yield* run("commit", "--allow-empty", "-m", "initial");
    for (const branch of ["feature/d", "feature/c", "feature/b", "feature/a"]) {
      yield* run("branch", branch);
    }
    yield* run("switch", "feature/a");
    const now = yield* DateTime.now;
    // The reflog only keeps seconds, so each step gets its own minute.
    const switchTo = (branch: string, minutes: number) =>
      git
        .execute({
          operation: "test",
          cwd: repo,
          args: ["switch", branch],
          env: { GIT_COMMITTER_DATE: DateTime.formatIso(DateTime.add(now, { minutes })) },
        })
        .pipe(Effect.andThen(Effect.sync(() => void (checkout.refName = branch))));
    const occurredAt = DateTime.formatIso(now);
    const projectId = ProjectId.make("project:finalization-branch");
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("evt:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Finalization",
        workspaceRoot: repo,
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    });
    const reader = ThreadId.make("reader");
    const switcher = ThreadId.make("switcher");
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [reader, switcher].map((id) =>
        threadCreatedEvent(
          `seed:${id}`,
          makeThread(id, now, { projectId, branch: "feature/a" }),
          now,
        ),
      ),
    });
    const agentRuns = (id: ThreadId, input: string, minutes: number) => {
      const completedAt = DateTime.add(now, { minutes, seconds: 30 });
      const item = makeTurnItem(id, TurnItemId.make(`${id}:${input}`), completedAt, {
        type: "command_execution",
        runId: RunId.make(`run:${id}`),
        input,
        startedAt: DateTime.add(now, { minutes, seconds: -30 }),
      });
      return sink.write({ events: [turnItemUpdatedEvent(`evt:${item.id}`, item)] });
    };

    const observer = yield* RunFinalization.RunFinalizationObserver;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const branchesAfterBothTurns = Effect.gen(function* () {
      for (const id of [switcher, reader]) {
        yield* observer.refresh(
          { cwd: repo, threadId: id, runId: RunId.make(`run:${id}`) },
          threads.dispatch,
        );
      }
      const shells = yield* Effect.forEach([switcher, reader], projections.getThreadShell);
      return shells.map((shell) => shell?.branch);
    });

    // One agent switches the shared folder while the other only reads.
    yield* agentRuns(reader, "cat README.md", 1);
    yield* agentRuns(switcher, "git switch feature/b", 1);
    yield* switchTo("feature/b", 1);
    assert.deepEqual(yield* branchesAfterBothTurns, ["feature/b", "feature/a"]);

    // The app and terminals switch the folder too, without any agent's command.
    yield* switchTo("feature/c", 2);
    assert.deepEqual(yield* branchesAfterBothTurns, ["feature/b", "feature/a"]);

    yield* agentRuns(reader, "git switch feature/d", 3);
    yield* switchTo("feature/d", 3);
    assert.deepEqual(yield* branchesAfterBothTurns, ["feature/b", "feature/d"]);

    // An agent that merges its pull request lands on the default branch.
    yield* agentRuns(reader, "git switch main", 4);
    yield* switchTo("main", 4);
    assert.deepEqual(yield* branchesAfterBothTurns, ["feature/b", "feature/d"]);
  }).pipe(Effect.scoped, Effect.provide(layerObserverWithCheckout(checkout)));
});
