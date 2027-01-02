import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2Run,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadPullRequestService from "./ThreadPullRequestService.ts";
import {
  checkpointCapturedEvent as makeCheckpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
  makeRootTurnNode,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";
import {
  makeProviderThread,
  makeRun,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  backgroundPolicyTestLayer,
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  repositoryIdentityResolverTestLayer,
} from "../../testkit/PullRequestFixtures.ts";

describe("ThreadPullRequestServiceV2 reads", () => {
  const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
  const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

  const defaultProject = (
    overrides: Partial<OrchestrationProjectShell> = {},
  ): OrchestrationProjectShell => ({
    id: ProjectId.make("project-1"),
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  });

  const makeThread = (
    id: string,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ): OrchestrationV2AppThread => {
    const threadId = ThreadId.make(id);
    return {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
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
      ...overrides,
    };
  };

  const checkpointCapturedEvent = (
    threadId: ThreadId,
    status: "ready" | "stale" = "ready",
  ): OrchestrationV2DomainEvent => ({
    type: "checkpoint.captured",
    id: EventId.make(`event:${threadId}:checkpoint`),
    threadId,
    occurredAt: NOW,
    payload: {
      id: CheckpointId.make(`checkpoint:${threadId}:1`),
      threadId,
      runId: null,
      scopeId: CheckpointScopeId.make(`scope:${threadId}:root`),
      nodeId: NodeId.make(`node:${threadId}:1`),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/t3/checkpoints/1"),
      status,
      files: [],
      capturedAt: NOW,
    },
  });

  const runCompletedEvent = (
    thread: OrchestrationV2AppThread,
    checkpointId: CheckpointId | null = null,
    overrides: Partial<OrchestrationV2Run> = {},
  ): OrchestrationV2DomainEvent => ({
    type: "run.updated",
    id: EventId.make(`event:${thread.id}:run:${checkpointId}`),
    threadId: thread.id,
    occurredAt: NOW,
    payload: {
      id: RunId.make("run-1"),
      threadId: thread.id,
      ordinal: 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message-1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      checkpointId,
      contextHandoffId: null,
      ...overrides,
    },
  });

  const scopeCreatedEvent = (
    scope: OrchestrationV2CheckpointScope,
  ): OrchestrationV2DomainEvent => ({
    type: "checkpoint-scope.created",
    id: EventId.make(`event:scope:${scope.id}`),
    threadId: scope.threadId,
    occurredAt: NOW,
    payload: scope,
  });

  const acmeIdentity = {
    canonicalKey: "github.com/acme/project",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/project.git",
    },
    provider: SourceControlProviderKind.make("github"),
    owner: "acme",
    name: "project",
  };

  interface HarnessOptions {
    readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
    readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
    readonly events?: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly checkpointScopes?: ReadonlyArray<OrchestrationV2CheckpointScope>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly gitManager?: Partial<GitManager.GitManager["Service"]>;
    readonly pullRequestService?: Partial<PullRequestService.PullRequestService["Service"]>;
    readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
    readonly backgroundPolicy?: Partial<BackgroundPolicy.BackgroundPolicy["Service"]>;
    readonly fileSystem?: Parameters<typeof FileSystem.layerNoop>[0];
    readonly activation?: Effect.Effect<void>;
    readonly beforePullRequestSnapshot?: Effect.Effect<void, never, SqlClient.SqlClient>;
    readonly onPullRequestSnapshot?: (
      snapshot: Effect.Success<
        ReturnType<Orchestrator.OrchestratorV2Shape["getPullRequestSnapshot"]>
      >,
    ) => Effect.Effect<void>;
    readonly forwardDispatch?: boolean;
    readonly onDispatch?: (command: OrchestrationV2ServerCommand) => void;
  }

  const makeHarnessLayer = (options: HarnessOptions) => {
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-pull-request-service" },
      ProviderAdapterRegistry.layerFromAdapters([]),
    ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));

    const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));

    const seedData = Layer.effectDiscard(
      Effect.gen(function* () {
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        for (const project of options.projects ?? []) {
          yield* projectStore.apply({
            sequence: 0,
            eventId: EventId.make(`seed:project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.createdAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              ...(project.defaultThreadEnvMode === undefined
                ? {}
                : { defaultThreadEnvMode: project.defaultThreadEnvMode }),
              ...(project.faviconPath === undefined ? {} : { faviconPath: project.faviconPath }),
              ...(project.projectIcon === undefined ? {} : { projectIcon: project.projectIcon }),
              scripts: project.scripts,
              ...(project.trackedFolders === undefined
                ? {}
                : { trackedFolders: project.trackedFolders }),
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          });
        }
        const eventSink = yield* EventSink.EventSinkV2;
        for (const thread of options.threads ?? []) {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`seed:thread:${thread.id}`),
                type: "thread.created",
                threadId: thread.id,
                occurredAt: thread.createdAt,
                payload: thread,
              },
            ],
          });
        }
        if (options.events !== undefined) yield* eventSink.write({ events: options.events });
        for (const scope of options.checkpointScopes ?? []) {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`seed:scope:${scope.id}`),
                type: "checkpoint-scope.created",
                threadId: scope.threadId,
                occurredAt: scope.createdAt,
                payload: scope,
              },
            ],
          });
        }
      }),
    ).pipe(Layer.provide(Layer.mergeAll(projectStoreLayer, baseRuntime)));

    const decoratedOrchestrator = Layer.effect(
      Orchestrator.OrchestratorV2,
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        return Orchestrator.OrchestratorV2.of({
          ...orchestrator,
          streamDomainEvents: options.domainEvents ?? Stream.never,
          getPullRequestSnapshot: (snapshotOptions) =>
            Effect.gen(function* () {
              if (options.beforePullRequestSnapshot !== undefined) {
                yield* options.beforePullRequestSnapshot.pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
              }
              const snapshot = yield* orchestrator.getPullRequestSnapshot(snapshotOptions);
              if (options.onPullRequestSnapshot !== undefined) {
                yield* options.onPullRequestSnapshot(snapshot);
              }
              return snapshot;
            }),
          dispatch: (command) => {
            options.onDispatch?.(command as OrchestrationV2ServerCommand);
            if (options.forwardDispatch === false) {
              return Effect.succeed({ sequence: 2, storedEvents: [] });
            }
            return orchestrator.dispatch(command);
          },
        });
      }),
    ).pipe(Layer.provide(Layer.mergeAll(baseRuntime, databaseLayer)));

    return Layer.mergeAll(
      seedData,
      projectStoreLayer,
      decoratedOrchestrator,
      gitManagerTestLayer(options.gitManager),
      pullRequestServiceTestLayer(options.pullRequestService),
      repositoryIdentityResolverTestLayer(options.resolveRepositoryIdentity),
      backgroundPolicyTestLayer(options.backgroundPolicy),
      Layer.succeed(ServerActivation.ServerActivation, options.activation ?? Effect.void),
      Layer.succeed(SecureRandom.SecureRandom, testCrypto),
      FileSystem.layerNoop(options.fileSystem ?? {}),
      Path.layer,
    );
  };

  it.effect("does not sweep branch pull requests while no client is connected", () =>
    Effect.gen(function* () {
      // Polling active branches without a connected client wastes GitHub requests.
      const thread = makeThread("idle-branch-thread", { branch: "feature/idle" });
      const project = defaultProject({ id: thread.projectId });
      const activation = yield* Deferred.make<void>();
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const turnLookup = yield* Deferred.make<void>();
      const lookups: Array<{ readonly refresh: boolean }> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        domainEvents: Stream.fromQueue(domainEvents),
        gitManager: {
          branchPullRequest: (_input, options) =>
            Effect.gen(function* () {
              const refresh = options?.refresh ?? false;
              lookups.push({ refresh });
              if (refresh) yield* Deferred.succeed(turnLookup, undefined);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        // No client holds an activity lease.
        backgroundPolicy: {
          shouldRunScopeWork: () => Effect.succeed(false),
          shouldRunOpportunisticWork: Effect.succeed(false),
        },
        activation: Deferred.await(activation),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);

        // A finished turn still discovers the pull request for its branch.
        yield* Queue.offer(domainEvents, runCompletedEvent(thread));
        yield* Deferred.await(turnLookup);
        yield* service.drain;
        const lookupsBeforeIdle = lookups.length;

        yield* TestClock.adjust("10 minutes");
        yield* service.drain;

        expect(lookups.slice(lookupsBeforeIdle)).toEqual([]);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect.each([
    {
      name: "looks up a finished turn's branch once when its checkpoint lands later",
      settlesFirst: true,
      requestedAt: NOW,
    },
    // A run left waiting by an older server settles in the commit that captures its checkpoint.
    {
      name: "looks up the branch of a run first settled by its checkpoint",
      settlesFirst: false,
      requestedAt: DateTime.subtract(NOW, { hours: 1 }),
    },
  ])("$name", ({ settlesFirst, requestedAt }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      const thread = makeThread("finished-turn-thread", { branch: "feature/finished" });
      const project = defaultProject({ id: thread.projectId });
      const completionHandled = yield* Deferred.make<void>();
      const captureCheckpoint = yield* Deferred.make<void>();
      const captureHandled = yield* Deferred.make<void>();
      const refreshedBranches: Array<string> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        // Normally the run completes in its own commit and checkpoint capture commits afterwards.
        domainEvents: Stream.fromIterable(settlesFirst ? [runCompletedEvent(thread)] : []).pipe(
          Stream.concat(
            Stream.fromEffectDrain(
              Deferred.succeed(completionHandled, undefined).pipe(
                Effect.andThen(Deferred.await(captureCheckpoint)),
              ),
            ),
          ),
          Stream.concat(
            Stream.make(
              scopeCreatedEvent({
                id: CheckpointScopeId.make("scope-api"),
                threadId: thread.id,
                runId: null,
                nodeId: NodeId.make("node-api"),
                parentScopeId: null,
                providerThreadId: null,
                kind: "manual",
                ordinalWithinParent: 1,
                advancesAppRunCount: false,
                cwd: "/worktrees/task/api",
                repositoryPath: "/workspace/project/api",
                createdAt: NOW,
              }),
              checkpointCapturedEvent(thread.id),
              runCompletedEvent(thread, CheckpointId.make(`checkpoint:${thread.id}:1`), {
                requestedAt,
              }),
            ),
          ),
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(captureHandled, undefined))),
          Stream.concat(Stream.never),
        ),
        gitManager: {
          branchPullRequest: (input, options) =>
            Effect.sync(() => {
              if (options?.refresh) refreshedBranches.push(input.branch);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.await(completionHandled);
        yield* service.drain;
        yield* Deferred.succeed(captureCheckpoint, undefined);
        yield* Deferred.await(captureHandled);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(refreshedBranches).toEqual(["feature/finished"]);
    }),
  );

  it.effect("asks the host again after a rollback", () =>
    Effect.gen(function* () {
      const thread = makeThread("rolled-back-thread", { branch: "feature/rolled-back" });
      const project = defaultProject({ id: thread.projectId });
      const handled = yield* Deferred.make<void>();
      const refreshedBranches: Array<string> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        domainEvents: Stream.make(
          checkpointCapturedEvent(thread.id, "stale"),
          runCompletedEvent(thread, CheckpointId.make(`checkpoint:${thread.id}:1`), {
            status: "rolled_back",
          }),
        ).pipe(
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(handled, undefined))),
          Stream.concat(Stream.never),
        ),
        gitManager: {
          branchPullRequest: (input, options) =>
            Effect.sync(() => {
              if (options?.refresh) refreshedBranches.push(input.branch);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.await(handled);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(refreshedBranches).toEqual(["feature/rolled-back"]);
    }),
  );

  it.effect("refreshes linked-thread readers at most every 10s while activity reorders them", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "acme/web",
        number: 7,
        url: "https://github.com/acme/web/pull/7",
        source: "agent" as const,
        linkedAt: "2026-09-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const linked = (id: string): OrchestrationV2DomainEvent => {
        const thread = makeThread(id, { pullRequests: [link] });
        return {
          type: "thread.pull-request-synced",
          id: EventId.make(`event:linked:${id}`),
          threadId: thread.id,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: NOW,
          payload: thread,
        };
      };
      const activity = (id: string, second: number): OrchestrationV2DomainEvent => {
        const occurredAt = DateTime.makeUnsafe(
          `2026-09-20T00:00:${String(second).padStart(2, "0")}Z`,
        );
        const threadId = ThreadId.make(id);
        return {
          type: "message.updated",
          id: EventId.make(`event:activity:${id}:${second}`),
          threadId,
          occurredAt,
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make(`msg:${id}:${second}`),
            threadId,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: "update",
            attachments: [],
            streaming: false,
            createdAt: occurredAt,
            updatedAt: occurredAt,
          },
        };
      };
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const notified = yield* Queue.unbounded<void>();
      const dependencies = makeHarnessLayer({
        domainEvents: Stream.fromQueue(domainEvents),
        pullRequestService: {
          notifyLinkedThreadsChanged: Queue.offer(notified, undefined).pipe(Effect.asVoid),
        },
        backgroundPolicy: {
          shouldRunOpportunisticWork: Effect.succeed(false),
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();

        yield* Queue.offerAll(domainEvents, [linked("a"), linked("b"), activity("a", 1)]);
        yield* Queue.takeN(notified, 3);
        // Two turns on threads linked to one pull request swap its top thread on every event.
        yield* Queue.offerAll(
          domainEvents,
          Array.from({ length: 20 }, (_, index) => activity(index % 2 ? "a" : "b", index + 2)),
        );
        // A link change still refreshes at once, and marks the burst as processed.
        yield* Queue.offer(domainEvents, linked("c"));
        yield* Queue.take(notified);
        expect(yield* Queue.size(notified)).toBe(0);

        yield* TestClock.adjust("10 seconds");
        yield* Queue.take(notified);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(notified)).toBe(0);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect.each([
    {
      worktree: "a linked worktree",
      existingPaths: ["/workspace/worktree", "/workspace/worktree/.git"],
      cwd: "/workspace/worktree",
    },
    {
      worktree: "a missing folder",
      existingPaths: [],
      cwd: "/workspace/project",
    },
  ] as const)("looks up a branch whose worktree is $worktree in $cwd", ({ existingPaths, cwd }) =>
    Effect.gen(function* () {
      const thread = makeThread("worktree-thread", {
        settledOverride: "settled",
        settledAt: NOW,
        branch: "feature/worktree",
        worktreePath: "/workspace/worktree",
      });
      const project = defaultProject({ id: thread.projectId });
      const activation = yield* Deferred.make<void>();
      const sweepStarted = yield* Deferred.make<void>();
      const lookupCwds: Array<string> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        onPullRequestSnapshot: () => Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid),
        gitManager: {
          branchPullRequest: (input) =>
            Effect.sync(() => {
              lookupCwds.push(input.cwd);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        activation: Deferred.await(activation),
        fileSystem: {
          exists: (path) => Effect.succeed(existingPaths.some((entry) => entry === path)),
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Deferred.await(sweepStarted);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(lookupCwds).toEqual([cwd]);
    }),
  );

  it.effect.each([
    // Shared project checkouts (cwd === repositoryPath) are never auto-linked because another
    // thread or user can switch their branches at any time.
    { name: "in the project folder", checkouts: "/workspace/wrapper", branch: null, links: false },
    // Task-folder worktrees belong to the thread; `web` stands for a checkout off its branch.
    {
      name: "in a task folder",
      checkouts: "/worktrees/wrapper/task",
      branch: "feature/api",
      links: true,
    },
  ])(
    "only links open pull requests of thread-owned tracked checkouts ($name)",
    ({ checkouts, branch, links }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = makeThread("repositories-thread", {
            branch,
            worktreePath: branch === null ? null : checkouts,
          });
          const project = defaultProject({
            id: thread.projectId,
            title: "Wrapper",
            workspaceRoot: "/workspace/wrapper",
            trackedFolders: ["api", "web", "docs"].map((name) => ({
              name,
              path: `/workspace/wrapper/${name}`,
            })),
          });
          // The thread changed api and web, and a folder the project no longer tracks.
          const checkpointScopes: ReadonlyArray<OrchestrationV2CheckpointScope> = [
            "api",
            "web",
            "removed",
          ].map((name, index) => ({
            id: CheckpointScopeId.make(`scope-${name}`),
            threadId: thread.id,
            runId: null,
            nodeId: NodeId.make(`node-${name}`),
            parentScopeId: null,
            providerThreadId: null,
            kind: "manual",
            ordinalWithinParent: index,
            advancesAppRunCount: false,
            cwd: `${checkouts}/${name}`,
            repositoryPath: `/workspace/wrapper/${name}`,
            createdAt: NOW,
          }));
          const activation = yield* Deferred.make<void>();
          const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const refreshed = yield* Queue.unbounded<void>();
          const lookedUp = yield* Queue.unbounded<void>();
          const lookups: Array<{ readonly cwd: string; readonly branch: string }> = [];
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const dependencies = makeHarnessLayer({
            projects: [project],
            threads: [thread],
            checkpointScopes,
            domainEvents: Stream.fromQueue(domainEvents),
            onPullRequestSnapshot: () => Queue.offer(refreshed, undefined).pipe(Effect.asVoid),
            onDispatch: (command) => {
              dispatched.push(command);
            },
            gitManager: {
              readNonDefaultBranch: (cwd) =>
                Effect.succeed(
                  cwd.endsWith("/api") ? "feature/api" : branch === null ? null : "other",
                ),
              branchPullRequest: (input) =>
                Queue.offer(lookedUp, undefined).pipe(
                  Effect.map(() => {
                    lookups.push(input);
                    return {
                      number: 7,
                      title: "API change",
                      url: "https://github.com/Acme/API/pull/7",
                      baseRef: "main",
                      headRef: input.branch,
                      state: "open" as const,
                      repositoryKey: "github.com/acme/api",
                      updatedAt: null,
                    };
                  }),
                ),
            },
            backgroundPolicy: {
              shouldRunScopeWork: () => Effect.succeed(false),
              shouldRunOpportunisticWork: Effect.succeed(false),
            },
            activation: Deferred.await(activation),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadPullRequestService.make;
            yield* service.start();
            yield* Deferred.succeed(activation, undefined);
            // The startup sweep asks no repository.
            yield* Queue.take(refreshed);
            yield* service.drain;
            expect(lookups).toEqual([]);

            // The first capture that finds a changed repository records its scope.
            yield* Queue.offer(domainEvents, scopeCreatedEvent(checkpointScopes[0]!));
            yield* Queue.take(refreshed);
            if (!links) {
              yield* service.drain;
              expect(lookups).toEqual([]);
              expect(dispatched).toEqual([]);
              return;
            }
            yield* Queue.take(lookedUp);
            yield* service.drain;

            // Only the repository on a branch of its own is asked, and nothing touches the
            // thread's own branch.
            expect(lookups).toEqual([{ cwd: `${checkouts}/api`, branch: "feature/api" }]);
            expect(dispatched).toMatchObject([
              {
                type: "thread.pull-request.link",
                commandId:
                  "server:thread-repository-pull-request:repositories-thread:github.com/acme/api#7",
                threadId: thread.id,
                host: "github.com",
                repository: "acme/api",
                number: 7,
                source: "created",
              },
            ]);

            // The real Orchestrator persisted the link above, so a second turn does not re-link it.
            yield* Queue.offer(domainEvents, runCompletedEvent(thread));
            yield* Queue.take(refreshed);
            yield* Queue.take(lookedUp);
            yield* service.drain;
            expect(dispatched).toHaveLength(1);
          }).pipe(Effect.provide(dependencies));
        }),
      ),
  );

  it.effect.each([
    { state: "open", checkedOut: false },
    { state: "merged", checkedOut: false },
    { state: "merged", checkedOut: true },
  ] as const)(
    "associates a $state branch PR (checkedOut=$checkedOut) only with threads that predate its completion or saved it",
    ({ state, checkedOut }) =>
      Effect.gen(function* () {
        const reference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const terminalAt = "2026-09-19T00:00:00.000Z";
        const detected = {
          number: 42,
          url: reference.url,
          title: "Previous staging work",
          baseRef: "main",
          headRef: "staging",
          state,
          updatedAt: terminalAt,
          closedAt: null,
          mergedAt: state === "merged" ? terminalAt : null,
          repositoryKey: "github.com/acme/project",
        };
        const threads = [
          makeThread("older", { createdAt: DateTime.makeUnsafe("2026-09-18T00:00:00Z") }),
          makeThread("same-time", { createdAt: DateTime.makeUnsafe(terminalAt) }),
          makeThread("new"),
          makeThread("saved", { branchPullRequest: reference }),
          makeThread("explicit", { linkedPullRequest: reference }),
        ].map((thread) => ({ ...thread, branch: "staging" }));
        const project = defaultProject({ id: reference.projectId });
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads,
          onPullRequestSnapshot: () =>
            Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () => Effect.succeed(detected),
            checkedOutPullRequest: () => Effect.succeed(checkedOut),
          },
          pullRequestService: {
            summary: () =>
              Effect.succeed({
                ...detected,
                ...reference,
                provider: SourceControlProviderKind.make("github"),
                baseBranch: detected.baseRef,
                headBranch: detected.headRef,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        const sortedActual = commands
          .map((command) => {
            if (command.type !== "thread.pull-request.sync") throw new Error(command.type);
            expect(command).not.toHaveProperty("linkedPullRequest");
            return [command.threadId, command.branchPullRequest] as const;
          })
          .toSorted(([left], [right]) => left.localeCompare(right));
        const sortedExpected = (
          state === "open" || checkedOut
            ? ["older", "same-time", "new", "explicit"]
            : ["older", "same-time"]
        )
          .toSorted((left, right) => left.localeCompare(right))
          .map((id) => [id, reference] as const);

        expect(sortedActual).toEqual(sortedExpected);
      }),
  );

  interface TurnEndCase {
    readonly name: string;
    readonly worktreePath?: string;
    readonly folder?: string | null;
    readonly follows: boolean;
    readonly late?: boolean;
    readonly shared?: boolean;
    readonly relationship?: "fork" | "subagent";
    readonly other?: Partial<OrchestrationV2AppThread>;
    readonly run?: Partial<OrchestrationV2Run>;
  }

  it.effect.each<TurnEndCase>([
    { name: "a switched project folder", follows: true },
    { name: "the default branch", folder: null, follows: false },
    { name: "a worktree", worktreePath: "/worktrees/a", follows: false },
    {
      name: "a folder moved before a late delegated update",
      late: true,
      follows: false,
    },
    { shared: true, name: "a folder another thread was running in", follows: false },
    {
      shared: true,
      name: "a folder another thread had finished in",
      run: { completedAt: DateTime.subtract(NOW, { minutes: 1 }) },
      follows: true,
    },
    {
      shared: true,
      name: "a folder its own fork was running in",
      relationship: "fork",
      follows: false,
    },
    {
      shared: true,
      name: "a folder its own subagent was running in",
      relationship: "subagent",
      follows: true,
    },
    {
      shared: true,
      name: "a folder a thread deleted earlier left unfinished in",
      other: { deletedAt: DateTime.subtract(NOW, { minutes: 1 }) },
      run: { status: "running", completedAt: null },
      follows: true,
    },
    {
      shared: true,
      name: "a folder a since-moved thread ran in",
      other: { worktreePath: "/moved" },
      follows: false,
    },
  ])(
    "a turn ending on $name saves that branch and its pull request together: $follows",
    ({
      worktreePath = null,
      folder = "feature/b",
      late,
      shared,
      relationship,
      other,
      run,
      follows,
    }) =>
      Effect.gen(function* () {
        const thread = makeThread("project-folder-thread", { branch: "feature/a", worktreePath });
        const otherThread = makeThread("other-thread", {
          ...other,
          ...(relationship && {
            lineage: {
              rootThreadId: thread.id,
              parentThreadId: thread.id,
              relationshipToParent: relationship,
            },
          }),
        });
        const otherRun = runCompletedEvent(otherThread, null, {
          id: RunId.make("other-run"),
          ...run,
        });
        const project = defaultProject({ id: thread.projectId });
        const activation = yield* Deferred.make<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const snapshots = yield* Queue.unbounded<void>();
        const lookups = yield* Queue.unbounded<string>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread, otherThread],
          events: shared ? [otherRun] : [],
          checkpointScopes: shared
            ? [
                {
                  id: CheckpointScopeId.make("scope-other"),
                  threadId: otherThread.id,
                  runId: RunId.make("other-run"),
                  nodeId: NodeId.make("node-other"),
                  parentScopeId: null,
                  providerThreadId: null,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: project.workspaceRoot,
                  createdAt: NOW,
                },
              ]
            : [],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(snapshots, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            readNonDefaultBranch: () => Effect.succeed(folder),
            branchPullRequest: ({ branch }) =>
              Queue.offer(lookups, branch).pipe(
                Effect.as(
                  branch === "feature/b"
                    ? {
                        number: 8,
                        title: "B",
                        url: "https://github.com/acme/project/pull/8",
                        baseRef: "main",
                        headRef: branch,
                        state: "open" as const,
                        repositoryKey: "github.com/acme/project",
                        updatedAt: null,
                      }
                    : null,
                ),
              ),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(snapshots);
          yield* service.drain;
          yield* Queue.takeAll(lookups);
          expect(commands).toEqual([]);

          // No checkpoint: capture can fail, so a late update may carry none either.
          yield* Queue.offer(domainEvents, {
            ...runCompletedEvent(thread),
            ...(late && { occurredAt: DateTime.add(NOW, { minutes: 1 }) }),
          });
          expect(yield* Queue.take(lookups)).toBe(follows ? "feature/b" : "feature/a");
          yield* service.drain;
          expect(commands).toMatchObject(
            follows
              ? [
                  {
                    type: "thread.metadata.update",
                    threadId: thread.id,
                    branch: "feature/b",
                    expectedBranch: "feature/a",
                    expectedWorktreePath: null,
                  },
                  { type: "thread.pull-request.sync", branchPullRequest: { number: 8 } },
                ]
              : [],
          );
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "follows a project folder branch switch when recovering a legacy waiting run renamed during capture",
    () =>
      Effect.gen(function* () {
        const startedAt = DateTime.subtract(NOW, { hours: 1 });
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const thread = makeThread("legacy-waiting-branch-thread", {
          branch: "feature/a",
          worktreePath: null,
          createdAt: startedAt,
          updatedAt: startedAt,
        });
        const project = defaultProject({ id: thread.projectId });
        const runId = RunId.make("run:legacy-waiting-branch");
        const scopeId = CheckpointScopeId.make("scope:legacy-waiting-branch");
        const rootNodeId = NodeId.make("node:legacy-waiting-branch");
        const providerThreadId = ProviderThreadId.make("provider-thread:legacy-waiting-branch");
        const baselineCheckpoint = makeCheckpoint(thread.id, scopeId, 0, startedAt, {
          id: CheckpointId.make("checkpoint:legacy-waiting-branch:0"),
          nodeId: rootNodeId,
          ref: CheckpointRef.make("checkpoint-ref:legacy-waiting-branch:0"),
        });
        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          runEvent(
            "event:legacy-waiting-branch:run",
            "run.updated",
            makeRun(thread.id, runId, startedAt, {
              providerThreadId,
              rootNodeId,
              status: "waiting",
              completedAt: null,
            }),
            startedAt,
          ),
          nodeUpdatedEvent(
            "event:legacy-waiting-branch:node",
            makeRootTurnNode(thread.id, runId, rootNodeId, scopeId, providerThreadId, startedAt, {
              status: "waiting",
            }),
            startedAt,
          ),
          providerThreadUpdatedEvent(
            "event:legacy-waiting-branch:provider-thread",
            makeProviderThread(thread.id, providerThreadId, startedAt, {
              ownerNodeId: rootNodeId,
              lastRunOrdinal: 1,
            }),
          ),
          checkpointScopeCreatedEvent(
            "event:legacy-waiting-branch:scope",
            makeCheckpointScope(thread.id, scopeId, startedAt, {
              runId,
              nodeId: rootNodeId,
              providerThreadId,
            }),
            startedAt,
          ),
          makeCheckpointCapturedEvent(
            "event:legacy-waiting-branch:baseline",
            baselineCheckpoint,
            startedAt,
          ),
        ];

        const databaseLayer = SqlitePersistence.layerMemory;
        const baseRuntime = ProviderReplayHarness.layerWithRegistry(
          { name: "thread-pull-request-legacy-capture" },
          ProviderAdapterRegistry.layerFromAdapters([]),
        ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));
        const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
        const activation = yield* Deferred.make<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const snapshots = yield* Queue.unbounded<void>();
        const lookups = yield* Queue.unbounded<string>();
        const commands: Array<OrchestrationV2ServerCommand> = [];

        yield* Effect.gen(function* () {
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          yield* projectStore.apply({
            sequence: 0,
            eventId: EventId.make(`seed:project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.createdAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              scripts: project.scripts,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          });
          const realEventSink = yield* EventSink.EventSinkV2;
          yield* realEventSink.write({
            events: [
              {
                id: EventId.make(`seed:thread:${thread.id}`),
                type: "thread.created",
                threadId: thread.id,
                occurredAt: thread.createdAt,
                payload: thread,
              },
              ...seedEvents,
            ],
          });

          const realOrchestrator = yield* Orchestrator.OrchestratorV2;
          const prOrchestrator = Orchestrator.OrchestratorV2.of({
            ...realOrchestrator,
            streamDomainEvents: Stream.fromQueue(domainEvents),
            getPullRequestSnapshot: (snapshotOptions) =>
              realOrchestrator
                .getPullRequestSnapshot(snapshotOptions)
                .pipe(Effect.tap(() => Queue.offer(snapshots, undefined))),
            dispatch: (command) => {
              commands.push(command as OrchestrationV2ServerCommand);
              return realOrchestrator.dispatch(command);
            },
          });

          const service = yield* ThreadPullRequestService.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(Orchestrator.OrchestratorV2, prOrchestrator),
                gitManagerTestLayer({
                  readNonDefaultBranch: () => Effect.succeed("feature/b"),
                  branchPullRequest: ({ branch }) =>
                    Queue.offer(lookups, branch).pipe(
                      Effect.as(
                        branch === "feature/b"
                          ? {
                              number: 8,
                              title: "B",
                              url: "https://github.com/acme/project/pull/8",
                              baseRef: "main",
                              headRef: branch,
                              state: "open" as const,
                              repositoryKey: "github.com/acme/project",
                              updatedAt: null,
                            }
                          : null,
                      ),
                    ),
                }),
                pullRequestServiceTestLayer(),
                repositoryIdentityResolverTestLayer(() => Effect.succeed(acmeIdentity)),
                backgroundPolicyTestLayer(),
                Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
                Layer.succeed(SecureRandom.SecureRandom, testCrypto),
                FileSystem.layerNoop({}),
                Path.layer,
              ),
            ),
          );
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(snapshots);
          yield* service.drain;
          yield* Queue.takeAll(lookups);
          expect(commands).toEqual([]);

          yield* TestClock.adjust("1 second");
          const capturedAt = yield* DateTime.now;
          const captured = makeCheckpoint(thread.id, scopeId, 1, capturedAt, {
            id: CheckpointId.make("checkpoint:legacy-waiting-branch:1"),
            runId,
            nodeId: rootNodeId,
            parentCheckpointId: baselineCheckpoint.id,
            appRunOrdinal: 1,
            ref: CheckpointRef.make("checkpoint-ref:legacy-waiting-branch:1"),
          });
          let renamedAt: DateTime.Utc | undefined;
          const captureCommands: Array<OrchestrationV2DomainEvent> = [];
          const decoratedCheckpointLayer = Layer.effect(
            CheckpointService.CheckpointServiceV2,
            Effect.map(CheckpointService.CheckpointServiceV2, (base) =>
              CheckpointService.CheckpointServiceV2.of({
                ...base,
                materializeBaselineCheckpoint: () =>
                  Effect.die("baseline materialization must be skipped when ordinal 0 is ready"),
                capture: () =>
                  Effect.gen(function* () {
                    yield* TestClock.adjust("1 second");
                    renamedAt = yield* DateTime.now;
                    yield* realOrchestrator.dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make("command:legacy-waiting-branch:rename"),
                      threadId: thread.id,
                      title: "Renamed during capture",
                    });
                    return captured;
                  }).pipe(Effect.orDie),
              }),
            ),
          ).pipe(
            Layer.provide(
              Layer.fresh(CheckpointService.layer).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    IdAllocator.layer,
                    Layer.merge(NodeServices.layer, workspaceFoldersTestLayer()),
                    checkpointStoreTestLayer(),
                  ),
                ),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
          );

          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((capture) =>
            capture.execute({ threadId: thread.id, runId, scopeId }),
          ).pipe(
            Effect.provide(
              Layer.fresh(CheckpointCaptureService.layer).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    decoratedCheckpointLayer,
                    Layer.succeed(EventSink.EventSinkV2, {
                      ...realEventSink,
                      commitCommand: (input) =>
                        realEventSink.commitCommand(input).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              captureCommands.push(...input.events);
                            }),
                          ),
                        ),
                    }),
                    IdAllocator.layer,
                    Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStore),
                    ThreadCommandExecutor.layer,
                  ),
                ),
                Layer.provide(baseRuntime),
              ),
            ),
          );

          expect(renamedAt).toBeDefined();
          const afterCapture = yield* projectionStore.getThreadProjection(thread.id);
          expect(afterCapture.thread.title).toBe("Renamed during capture");
          expect(DateTime.formatIso(afterCapture.thread.updatedAt)).toBe(
            DateTime.formatIso(renamedAt!),
          );
          const capturedRunEvent = captureCommands.find((event) => event.type === "run.updated");
          expect(capturedRunEvent?.type).toBe("run.updated");
          if (capturedRunEvent?.type !== "run.updated") return;
          expect(DateTime.formatIso(capturedRunEvent.occurredAt)).toBe(
            DateTime.formatIso(capturedAt),
          );
          expect(capturedRunEvent.cleanup).toBe(true);
          expect(capturedRunEvent.payload.completedAt).toBeDefined();
          expect(DateTime.formatIso(capturedRunEvent.payload.completedAt!)).toBe(
            DateTime.formatIso(capturedAt),
          );

          for (const event of captureCommands) yield* Queue.offer(domainEvents, event);
          expect(yield* Queue.take(lookups)).toBe("feature/b");
          yield* service.drain;
          expect(commands).toMatchObject([
            {
              type: "thread.metadata.update",
              threadId: thread.id,
              branch: "feature/b",
              expectedBranch: "feature/a",
              expectedWorktreePath: null,
            },
            { type: "thread.pull-request.sync", branchPullRequest: { number: 8 } },
          ]);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              baseRuntime,
              projectStoreLayer,
              Layer.succeed(SecureRandom.SecureRandom, testCrypto),
            ),
          ),
        );
      }),
  );

  it.effect.each([{ sameBranch: false }, { sameBranch: true }] as const)(
    "restores a merged automatic PR only for its own branch (sameBranch=$sameBranch)",
    ({ sameBranch }) =>
      Effect.gen(function* () {
        const savedReference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const thread = makeThread("branch-pr-thread", {
          branch: "main",
          branchPullRequest: savedReference,
          linkedPullRequest: savedReference,
        });
        const project = defaultProject({ id: thread.projectId });
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let snapshotThread: unknown;
        let dropped = false;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          beforePullRequestSnapshot: Effect.gen(function* () {
            if (dropped) return;
            dropped = true;
            const sql = yield* SqlClient.SqlClient;
            for (const table of [
              "orchestration_v2_projection_turn_items",
              "orchestration_v2_projection_messages",
              "orchestration_v2_projection_provider_threads",
              "orchestration_v2_projection_runs",
            ]) {
              yield* sql.unsafe(`DROP TABLE ${table}`);
            }
          }).pipe(Effect.orDie),
          onPullRequestSnapshot: (snapshot) => {
            snapshotThread = snapshot.threads[0];
            return Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid);
          },
          // The projection tables above were intentionally dropped to prove snapshot isolation.
          forwardDispatch: false,
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () => Effect.succeed(null),
          },
          pullRequestService: {
            summary: () =>
              Effect.succeed({
                ...savedReference,
                provider: SourceControlProviderKind.make("github"),
                title: "Previous branch work",
                state: "merged",
                headBranch: sameBranch ? "main" : "feature/previous-work",
                baseBranch: "release",
                updatedAt: "2026-09-19T00:00:00.000Z",
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(snapshotThread).toHaveProperty("createdAt", NOW);
        if (sameBranch) {
          expect(commands).toEqual([]);
        } else {
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            type: "thread.pull-request.sync",
            threadId: thread.id,
            snapshotSequence: 1,
            expected: {
              workspaceRoot: project.workspaceRoot,
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              linkedPullRequest: savedReference,
              branchPullRequest: savedReference,
            },
            branchPullRequest: null,
          });
          expect(commands[0]).not.toHaveProperty("linkedPullRequest");
        }
      }),
  );

  const mergedPullRequest43 = {
    number: 43,
    title: "Replacement work",
    url: "https://github.com/acme/project/pull/43",
    baseRef: "main",
    headRef: "feature/replaced",
    state: "merged" as const,
    repositoryKey: "github.com/acme/project",
    updatedAt: "2026-09-19T00:00:00.000Z",
    closedAt: null,
    mergedAt: "2026-09-19T00:00:00.000Z",
  };

  it.effect.each([
    { name: "reopened", fresh: { ...mergedPullRequest43, state: "open" as const }, writes: false },
    { name: "the same merged PR", fresh: mergedPullRequest43, writes: true },
  ])("saves a remembered merged PR only when fresh git state finds $name", ({ fresh, writes }) =>
    Effect.gen(function* () {
      const savedReference = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/project",
        number: 42,
        url: "https://github.com/acme/project/pull/42",
      };
      const thread = makeThread("replaced-branch-thread", {
        createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
        branch: mergedPullRequest43.headRef,
        branchPullRequest: savedReference,
      });
      const project = defaultProject({ id: thread.projectId });
      const activation = yield* Deferred.make<void>();
      const sweeps = yield* Queue.unbounded<void>();
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const observedBackground: Array<boolean> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
        onDispatch: (command) => {
          commands.push(command);
        },
        // Only the fresh read disagrees with the remembered detection.
        gitManager: {
          branchPullRequest: (_input, options) =>
            Effect.gen(function* () {
              observedBackground.push(yield* VcsProcess.Background);
              return options?.freshGitState === true ? fresh : mergedPullRequest43;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        backgroundPolicy: {
          shouldRunOpportunisticWork: Effect.succeed(true),
        },
        activation: Deferred.await(activation),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Queue.take(sweeps);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(observedBackground.length).toBeGreaterThan(0);
      expect(observedBackground.every(Boolean)).toBe(true);
      expect(
        commands.map((command) =>
          command.type === "thread.pull-request.sync" ? command.branchPullRequest : command.type,
        ),
      ).toEqual(
        writes
          ? [
              {
                projectId: project.id,
                repository: "acme/project",
                number: 43,
                url: mergedPullRequest43.url,
              },
            ]
          : [],
      );
    }),
  );
});
