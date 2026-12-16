import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  type RepositoryIdentity,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as CheckpointRollback from "./CheckpointRollbackService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessions from "./ProviderSessionManager.ts";
import * as ProviderTurnControl from "./ProviderTurnControlService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import * as RuntimeRequests from "./RuntimeRequestService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitles from "./ThreadTitleRegenerationService.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";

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

const makeMemoryPersistence = () => {
  const db = SqlitePersistence.layerMemory;
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(Layer.merge(db, NodeCrypto.layer)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(Layer.merge(stores, db)));
  return { db, stores, sink };
};

const layerFinalize = (input: {
  readonly capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>;
  readonly refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"];
}) => {
  const { stores, sink } = makeMemoryPersistence();
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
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
  return Layer.mergeAll(sink, finalization);
};

const seedCheckpointScope = (options?: {
  readonly threadId?: ThreadId;
  readonly projectId?: ProjectId;
  readonly runId?: RunId;
  readonly scopeId?: CheckpointScopeId;
  readonly branch?: string | null;
  readonly workspace?: OrchestrationV2AppThread["workspace"];
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const tid = options?.threadId ?? threadId;
    const pid = options?.projectId ?? ProjectId.make("project:finalization");
    const rid = options?.runId ?? runId;
    const sid = options?.scopeId ?? scopeId;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`evt:thread:${tid}`),
          type: "thread.created",
          threadId: tid,
          occurredAt: now,
          payload: {
            id: tid,
            projectId: pid,
            title: "Finalization",
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: options?.branch ?? null,
            worktreePath: "/repo",
            ...(options?.workspace === undefined ? {} : { workspace: options.workspace }),
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: tid },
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
          id: EventId.make(`evt:scope:${sid}`),
          type: "checkpoint-scope.created",
          threadId: tid,
          runId: rid,
          occurredAt: now,
          payload: {
            id: sid,
            threadId: tid,
            runId: rid,
            nodeId: NodeId.make("node:finalization"),
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/repo",
            ...(options?.workspace === undefined ? {} : { workspace: options.workspace }),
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
      yield* seedCheckpointScope();
      const service = yield* RunFinalization.RunFinalizationService;
      const finalize = yield* service
        .finalize({ threadId, runId, scopeId })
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

it.effect.each([false, true])(
  "completes finalization when the post-checkpoint workspace refresh fails (multi-repository: %s)",
  (multiRepository) => {
    const targetThreadId = ThreadId.make("thread_refresh_failure");
    const targetRunId = RunId.make("run_refresh_failure");
    const targetScopeId = CheckpointScopeId.make("scope_refresh_failure");
    const captured: string[] = [];
    const layer = layerFinalize({
      capture: Effect.sync(() => {
        captured.push("checkpoint");
      }),
      refresh: ({ cwd }) =>
        Effect.gen(function* () {
          captured.push(cwd);
          return yield* new RunFinalization.RunFinalizationRefreshError({
            cwd,
            cause: new Error("Git command timed out"),
          });
        }),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointScope({
        threadId: targetThreadId,
        runId: targetRunId,
        scopeId: targetScopeId,
        ...(multiRepository ? { workspace: workspaceFixture() } : {}),
      });
      const service = yield* RunFinalization.RunFinalizationService;
      yield* service.finalize({
        threadId: targetThreadId,
        runId: targetRunId,
        scopeId: targetScopeId,
      });
      assert.deepEqual(
        captured,
        multiRepository
          ? ["checkpoint", "/tasks/frontend", "/tasks/backend"]
          : ["checkpoint", "/repo"],
      );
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
  {
    label: "refreshes a secondary repository with a different branch",
    refName: "feature/backend",
    isDefaultRef: false,
    threadBranch: "feature/frontend",
    cwd: "/tasks/backend",
    workspace: workspaceFixture(),
    activeRunId: null,
    expected: true,
  },
] as const)("$label", (scenario) =>
  Effect.sync(() => {
    assert.equal(
      RunFinalization.shouldRefreshPullRequestStatus({
        refName: scenario.refName,
        isDefaultRef: scenario.isDefaultRef,
        threadBranch: scenario.threadBranch,
        ...("cwd" in scenario ? { cwd: scenario.cwd } : {}),
        ...("workspace" in scenario ? { workspace: scenario.workspace } : {}),
        activeRunId: scenario.activeRunId,
        completedRunId: runId,
      }),
      scenario.expected,
    );
  }),
);

const layerObserverWithRealStores = <R = never>(input: {
  readonly vcsStatus: Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]>;
  readonly projectService?: Partial<ProjectService.ProjectService["Service"]>;
  readonly projectEnrichmentLayer?: Layer.Layer<
    ProjectEnrichment.ProjectEnrichmentService,
    never,
    R
  >;
}) => {
  const { stores, sink } = makeMemoryPersistence();
  const enrichmentLayer =
    input.projectEnrichmentLayer ??
    ProjectEnrichment.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    );
  const observer = RunFinalization.layerObserver.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        enrichmentLayer,
        Layer.succeed(WorkspaceEntries.WorkspaceEntries, {
          refresh: () => Effect.void,
        } as unknown as WorkspaceEntries.WorkspaceEntries["Service"]),
        Layer.succeed(PullRequestService.PullRequestService, {
          refreshAfterTurn: () => Effect.void,
        } as unknown as PullRequestService.PullRequestService["Service"]),
        Layer.succeed(
          VcsStatusBroadcaster.VcsStatusBroadcaster,
          input.vcsStatus as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"],
        ),
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedNone,
          ...input.projectService,
        } as unknown as ProjectService.ProjectService["Service"]),
      ),
    ),
  );
  return Layer.mergeAll(sink, observer);
};

it.effect("returns from the post-turn refresh without waiting for the PR lookup", () => {
  const targetThreadId = ThreadId.make("thread-slow-forge");
  const completedRunId = RunId.make("completed-run");
  const layer = layerObserverWithRealStores({
    vcsStatus: {
      refreshLocalStatus: () =>
        Effect.succeed({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: "feature",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
        }),
      refreshPullRequestStatus: () => Effect.never,
    },
  });
  return Effect.gen(function* () {
    yield* seedCheckpointScope({
      threadId: targetThreadId,
      runId: completedRunId,
      scopeId: CheckpointScopeId.make("scope-slow-forge"),
      branch: "feature",
    });
    const observer = yield* RunFinalization.RunFinalizationObserver;
    const refresh = yield* observer
      .refresh({ cwd: "/repo", threadId: targetThreadId, runId: completedRunId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    const result = yield* Fiber.join(refresh);
    assert.isTrue(
      Option.isSome(result),
      "turn finalization waited on the forge PR lookup, blocking the thread's next turn",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("replaces a still-running PR lookup when a newer turn finishes", () => {
  const targetThreadId = ThreadId.make("thread-back-to-back");
  const completedRunId = RunId.make("completed-run");
  const firstInterrupted = Deferred.makeUnsafe<void>();
  const secondLookedUp = Deferred.makeUnsafe<void>();
  let lookups = 0;
  const layer = layerObserverWithRealStores({
    vcsStatus: {
      refreshLocalStatus: () =>
        Effect.succeed({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: "feature",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
        }),
      refreshPullRequestStatus: () =>
        ++lookups === 1
          ? Effect.never.pipe(
              Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
            )
          : Deferred.succeed(secondLookedUp, undefined).pipe(Effect.as(null)),
    },
  });
  return Effect.gen(function* () {
    yield* seedCheckpointScope({
      threadId: targetThreadId,
      runId: completedRunId,
      scopeId: CheckpointScopeId.make("scope-back-to-back"),
      branch: "feature",
    });
    const observer = yield* RunFinalization.RunFinalizationObserver;
    yield* observer.refresh({ cwd: "/repo", threadId: targetThreadId, runId: completedRunId });
    yield* observer.refresh({ cwd: "/repo", threadId: targetThreadId, runId: completedRunId });
    yield* Deferred.await(firstInterrupted);
    yield* Deferred.await(secondLookedUp);
    assert.strictEqual(lookups, 2);
  }).pipe(Effect.provide(layer));
});

const identityProjectId = ProjectId.make("project-identity-refresh");
const identityThreadId = ThreadId.make("thread-identity-refresh");
const identityRunId = RunId.make("completed-run");

const layerIdentityRefresh = <R>(
  workspaceRoot: string,
  resolver: Layer.Layer<RepositoryIdentityResolver.RepositoryIdentityResolver, never, R>,
) =>
  layerObserverWithRealStores({
    vcsStatus: {
      refreshLocalStatus: () =>
        Effect.succeed({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: true,
          refName: "main",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
        }),
    },
    projectService: {
      getById: () => Effect.succeedSome({ id: identityProjectId, workspaceRoot } as Project),
    },
    projectEnrichmentLayer: Layer.effect(
      ProjectEnrichment.ProjectEnrichmentService,
      ProjectEnrichment.make(),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          resolver,
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  });

it.effect("resolves the identity of a project whose remote was added during the turn", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-run-finalization-identity-test-",
    });
    const git = (args: ReadonlyArray<string>) =>
      processRunner.run({ command: "git", args: ["-C", workspaceRoot, ...args] });
    yield* git(["init"]);

    yield* Effect.gen(function* () {
      yield* seedCheckpointScope({
        threadId: identityThreadId,
        projectId: identityProjectId,
        runId: identityRunId,
        scopeId: CheckpointScopeId.make("scope-identity-real"),
        branch: "main",
      });
      const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
      // A shell read before the turn caches the folder as having no repository.
      assert.isNull(yield* enrichment.readRepositoryIdentity(workspaceRoot));

      yield* git(["remote", "add", "origin", "https://github.com/t3-triage/example-29929.git"]);
      const changes = yield* enrichment.subscribeChanges;
      const observer = yield* RunFinalization.RunFinalizationObserver;
      yield* observer.refresh({
        cwd: workspaceRoot,
        threadId: identityThreadId,
        runId: identityRunId,
      });

      const change = yield* PubSub.take(changes);
      assert.strictEqual(
        change.enrichment.repositoryIdentity?.locator.remoteUrl,
        "https://github.com/t3-triage/example-29929.git",
        "the project's repository identity is still null after the turn added a remote",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(layerIdentityRefresh(workspaceRoot, RepositoryIdentityResolver.layer)),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("returns from the post-turn refresh while the identity resolver is still running", () => {
  const workspaceRoot = "/repo-stubbed-identity";
  const identity: RepositoryIdentity = {
    canonicalKey: "example.test/stubbed-identity",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://example.test/stubbed-identity.git",
    },
  };
  const releaseResolver = Deferred.makeUnsafe<void>();
  let remoteAdded = false;
  const resolver = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (_cwd, options) =>
      options?.refresh
        ? Deferred.await(releaseResolver).pipe(
            Effect.map(() => {
              remoteAdded = true;
              return identity;
            }),
          )
        : Effect.sync(() => (remoteAdded ? identity : null)),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointScope({
      threadId: identityThreadId,
      projectId: identityProjectId,
      runId: identityRunId,
      scopeId: CheckpointScopeId.make("scope-identity-stubbed"),
      branch: "main",
    });
    const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
    assert.isNull(yield* enrichment.readRepositoryIdentity(workspaceRoot));
    const changes = yield* enrichment.subscribeChanges;
    const observer = yield* RunFinalization.RunFinalizationObserver;
    const refresh = yield* observer
      .refresh({ cwd: workspaceRoot, threadId: identityThreadId, runId: identityRunId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.isTrue(
      Option.isSome(yield* Fiber.join(refresh)),
      "turn finalization waited on the identity resolver, blocking the thread's next turn",
    );

    yield* Deferred.succeed(releaseResolver, undefined);
    const change = yield* PubSub.take(changes);
    assert.strictEqual(change.enrichment.repositoryIdentity?.canonicalKey, identity.canonicalKey);
  }).pipe(Effect.scoped, Effect.provide(layerIdentityRefresh(workspaceRoot, resolver)));
});

it.effect("starts the next turn while post-capture Git status is still pending", () => {
  const calls: string[] = [];
  const { db, stores, sink } = makeMemoryPersistence();
  const observer = RunFinalization.layerObserver.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.succeed(ProjectEnrichment.ProjectEnrichmentService, {
          readRepositoryIdentity: () => Effect.succeed(null),
          refreshRepositoryIdentity: () => Effect.succeed(null),
        } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Layer.succeed(WorkspaceEntries.WorkspaceEntries, {
          refresh: () => Effect.void,
        } as unknown as WorkspaceEntries.WorkspaceEntries["Service"]),
        Layer.succeed(PullRequestService.PullRequestService, {
          refreshAfterTurn: () => Effect.void,
        } as unknown as PullRequestService.PullRequestService["Service"]),
        Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
          refreshLocalStatus: () =>
            Effect.sync(() => {
              calls.push("refresh");
            }).pipe(Effect.andThen(Effect.never)),
        } as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]),
      ),
    ),
  );
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        observer,
        Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
          execute: () =>
            Effect.sync(() => {
              calls.push("capture");
            }),
        }),
      ),
    ),
  );
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        finalization,
        stores,
        ServerSettings.layerTest(),
        Layer.succeed(
          ProviderSessions.ProviderSessionManagerV2,
          {} as unknown as ProviderSessions.ProviderSessionManagerV2["Service"],
        ),
        Layer.succeed(
          ProviderTurnControl.ProviderTurnControlServiceV2,
          {} as unknown as ProviderTurnControl.ProviderTurnControlServiceV2["Service"],
        ),
        Layer.succeed(CheckpointRollback.CheckpointRollbackServiceV2, {
          execute: () => Effect.void,
        } as unknown as CheckpointRollback.CheckpointRollbackServiceV2["Service"]),
        Layer.succeed(
          RuntimeRequests.RuntimeRequestServiceV2,
          {} as unknown as RuntimeRequests.RuntimeRequestServiceV2["Service"],
        ),
        Layer.succeed(
          ThreadTitles.ThreadTitleRegenerationService,
          {} as unknown as ThreadTitles.ThreadTitleRegenerationService["Service"],
        ),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          recoverDelegatedTask: () => Effect.void,
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(
          ProjectionMaintenance.ProjectionMaintenanceV2,
          {} as unknown as ProjectionMaintenance.ProjectionMaintenanceV2["Service"],
        ),
        Layer.succeed(ProviderTurnStart.ProviderTurnStartServiceV2, {
          start: () =>
            Effect.sync(() => {
              calls.push("start");
            }),
        } as unknown as ProviderTurnStart.ProviderTurnStartServiceV2["Service"]),
      ),
    ),
  );
  const outbox = EffectOutbox.layer.pipe(Layer.provide(db));
  const worker = Layer.fresh(
    EffectWorker.layer.pipe(Layer.provideMerge(Layer.mergeAll(executor, outbox, stores, sink))),
  );
  return Effect.gen(function* () {
    yield* seedCheckpointScope();
    const queue = yield* EffectOutbox.EffectOutboxV2;
    const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* queue.enqueue([captureEffect, startEffect]);

    assert.equal(yield* effectWorker.drain(2), 2);
    const captured = Option.getOrThrow(yield* queue.get(captureEffect.id));
    const started = Option.getOrThrow(yield* queue.get(startEffect.id));
    assert.equal(captured.lastError, null);
    assert.equal(captured.status, "succeeded");
    assert.equal(captured.attemptCount, 1);
    assert.equal(captured.lastError, null);
    assert.equal(started.status, "succeeded");
    assert.equal(started.attemptCount, 1);
    assert.deepEqual(calls, ["capture", "refresh", "start"]);
  }).pipe(Effect.provide(worker));
});
