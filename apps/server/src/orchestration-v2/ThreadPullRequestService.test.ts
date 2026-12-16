import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadPullRequestService from "./ThreadPullRequestService.ts";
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

  const makeLocalStatus = (refName: string, isDefaultRef: boolean): VcsStatusLocalResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef,
    refName,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  });

  const checkpointCapturedEvent = (
    threadId: ThreadId,
    eventId = `event:${threadId}:checkpoint`,
  ): OrchestrationV2DomainEvent => ({
    type: "checkpoint.captured",
    id: EventId.make(eventId),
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
      status: "ready",
      files: [],
      capturedAt: NOW,
    },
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
        yield* Queue.offer(domainEvents, checkpointCapturedEvent(thread.id));
        yield* Deferred.await(turnLookup);
        yield* service.drain;
        const lookupsBeforeIdle = lookups.length;

        yield* TestClock.adjust("10 minutes");
        yield* service.drain;

        expect(lookups.slice(lookupsBeforeIdle)).toEqual([]);
      }).pipe(Effect.provide(dependencies));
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
    // The repositories are the project's own checkouts, each on whatever branch it is on.
    { name: "in the project folder", checkouts: "/workspace/wrapper", branch: null },
    // The repositories are the thread's worktrees; `web` stands for a checkout off its branch.
    { name: "in a task folder", checkouts: "/worktrees/wrapper/task", branch: "feature/api" },
  ])(
    "links the open pull request of each tracked repository a thread $name changed",
    ({ checkouts, branch }) =>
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
          const lookedUp = yield* Queue.unbounded<void>();
          const lookups: Array<{ readonly cwd: string; readonly branch: string }> = [];
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const dependencies = makeHarnessLayer({
            projects: [project],
            threads: [thread],
            checkpointScopes,
            domainEvents: Stream.fromQueue(domainEvents),
            onDispatch: (command) => {
              dispatched.push(command);
            },
            gitManager: {
              localStatus: ({ cwd }) =>
                Effect.succeed(
                  makeLocalStatus(
                    cwd.endsWith("/api") ? "feature/api" : branch === null ? "main" : "other",
                    !cwd.endsWith("/api") && branch === null,
                  ),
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
            yield* service.drain;
            expect(lookups).toEqual([]);

            yield* Queue.offer(domainEvents, checkpointCapturedEvent(thread.id, "event:turn-1"));
            yield* Queue.take(lookedUp);
            yield* service.drain;

            // Only the repository on a branch of its own is asked, and nothing touches the
            // thread's own branch.
            expect(lookups).toEqual([{ cwd: `${checkouts}/api`, branch: "feature/api" }]);
            expect(dispatched).toMatchObject([
              {
                type: "thread.pull-request.link",
                threadId: thread.id,
                host: "github.com",
                repository: "acme/api",
                number: 7,
                source: "created",
              },
            ]);

            // The real Orchestrator persisted the link above, so a second turn does not re-link it.
            yield* Queue.offer(domainEvents, checkpointCapturedEvent(thread.id, "event:turn-2"));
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
            yield* sql`INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (7, 'pr-discovery', 'thread', ${thread.id}, 2, 'thread.created',
                '2026-09-20T00:00:00.000Z', 'system', '{}', '{}', 2)`;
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
            snapshotSequence: 7,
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
            Effect.succeed(options?.freshGitState === true ? fresh : mergedPullRequest43),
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
  it.effect.each([
    { claimed: true, worktree: false },
    { claimed: false, worktree: false },
    { claimed: true, worktree: true },
  ] as const)(
    "a branch PR another thread linked is not given to the rest of the branch (claimed=$claimed, worktree=$worktree)",
    ({ claimed, worktree }) =>
      Effect.gen(function* () {
        const reference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 41,
          url: "https://github.com/acme/project/pull/41",
        };
        const link = {
          host: "github.com",
          repository: "acme/project",
          number: 41,
          url: reference.url,
          source: "created" as const,
          linkedAt: "2026-09-20T00:00:00.000Z",
          snapshot: null,
          stack: null,
        };
        const worktreePath = worktree ? "/workspace/worktree" : null;
        // The thread that opened the PR from the shared checkout, and two others on its branch.
        const owner = {
          ...threadShell("owner-thread"),
          branch: "staging",
          pullRequests: claimed ? [link] : [],
        };
        const bystander = {
          ...threadShell("bystander-thread"),
          branch: "staging",
          worktreePath,
          branchPullRequest: reference,
        };
        const fresh = { ...threadShell("fresh-thread"), branch: "staging", worktreePath };
        const threads = [owner, bystander, fresh];
        const project: OrchestrationProjectShell = {
          id: owner.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const detected: GitManager.GitBranchPullRequest = {
          number: 41,
          title: "Promote staging to main",
          url: reference.url,
          baseRef: "main",
          headRef: "staging",
          state: "open",
          repositoryKey: "github.com/acme/project",
          updatedAt: "2026-09-20T00:00:00.000Z",
        };
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            getPullRequestSnapshot: (options) =>
              Effect.gen(function* () {
                if (options.pullRequestNumber === undefined) {
                  yield* Deferred.succeed(sweepStarted, undefined);
                }
                return {
                  snapshotSequence: 1,
                  threads:
                    options.pullRequestNumber === undefined
                      ? threads
                      : threads.filter((thread) =>
                          (thread.pullRequests ?? []).some(
                            (entry) => entry.number === options.pullRequestNumber,
                          ),
                        ),
                };
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 2, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
            getShell: () => Effect.succeedSome(project),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: () => Effect.succeed(detected),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            notifyLinkedThreadsChanged: Effect.void,
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/project",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/project.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "acme",
                name: "project",
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        const saved = Object.fromEntries(
          commands.flatMap((command) =>
            command.type === "thread.pull-request.sync"
              ? [[command.threadId, command.branchPullRequest]]
              : [],
          ),
        );
        // A worktree is its thread's own branch, so its PR is still found there.
        const othersKeepIt = !claimed || worktree;
        expect(saved).toEqual({
          "owner-thread": reference,
          ...(othersKeepIt ? { "fresh-thread": reference } : { "bystander-thread": null }),
        });
      }),
  );

  it.effect.each([
    { trigger: "startup", bystanderState: "settled" },
    { trigger: "link", bystanderState: "settled" },
    { trigger: "startup", bystanderState: "lookup-failed" },
    { trigger: "unlinked-during-startup", bystanderState: "settled" },
  ] as const)(
    "a shared-checkout thread drops a branch PR another thread linked (on $trigger, $bystanderState)",
    ({ trigger, bystanderState }) =>
      Effect.gen(function* () {
        const reference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 41,
          url: "https://github.com/acme/project/pull/41",
        };
        const link = {
          host: "github.com",
          repository: "acme/project",
          number: 41,
          url: reference.url,
          source: "created" as const,
          linkedAt: "2026-09-20T00:00:00.000Z",
          snapshot: null,
          stack: null,
        };
        const settled = { settledAt: NOW, branchPullRequest: reference };
        let owner: OrchestrationV2ThreadShell = {
          ...threadShell("owner-thread"),
          branch: "staging",
          pullRequests: trigger === "link" ? [] : [link],
        };
        // Discovery never reads settled threads or corrects one whose lookup fails.
        let bystander: OrchestrationV2ThreadShell = {
          ...threadShell("bystander-thread"),
          branch: "staging",
          ...settled,
          ...(bystanderState === "lookup-failed" ? { settledAt: null } : {}),
        };
        const worktree = {
          ...threadShell("worktree-thread"),
          branch: "staging",
          worktreePath: "/workspace/worktree",
          ...settled,
        };
        const threads = () => [owner, bystander, worktree];
        const project: OrchestrationProjectShell = {
          id: owner.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const linked = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let fullReads = 0;
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromEffect(Deferred.await(sweepStarted)).pipe(
              Stream.drain,
              Stream.concat(
                trigger === "link"
                  ? Stream.fromEffect(
                      Effect.sync(() => {
                        owner = { ...owner, pullRequests: [link] };
                        return {
                          type: "thread.pull-request-synced",
                          threadId: owner.id,
                          payload: owner,
                        } as unknown as OrchestrationV2DomainEvent;
                      }),
                    )
                  : Stream.empty,
              ),
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(linked, undefined)).pipe(Stream.drain),
              ),
              Stream.concat(Stream.never),
            ),
            getPullRequestSnapshot: (options) =>
              Effect.gen(function* () {
                const read = {
                  snapshotSequence: 1,
                  threads: threads().filter(
                    (thread) =>
                      (options.threadId === undefined || thread.id === options.threadId) &&
                      (!options.unsettledOnly || thread.settledAt === null) &&
                      (options.pullRequestNumber === undefined ||
                        thread.branchPullRequest?.number === options.pullRequestNumber ||
                        (thread.pullRequests ?? []).some(
                          (entry) => entry.number === options.pullRequestNumber,
                        )),
                  ),
                };
                if (options.threadId === undefined && options.pullRequestNumber === undefined) {
                  fullReads += 1;
                  yield* Deferred.succeed(sweepStarted, undefined);
                }
                return read;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                if (
                  command.type === "thread.pull-request.sync" &&
                  command.threadId === bystander.id
                ) {
                  bystander = { ...bystander, branchPullRequest: command.branchPullRequest };
                }
                return { sequence: 2, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
            getShell: () => Effect.succeedSome(project),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: () =>
              Effect.suspend(() => {
                // The owner unlinks the PR after startup read the threads.
                if (trigger === "unlinked-during-startup") owner = { ...owner, pullRequests: [] };
                return bystanderState === "lookup-failed"
                  ? Effect.die(new Error("git is unavailable"))
                  : Effect.succeed(null);
              }),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            notifyLinkedThreadsChanged: Effect.void,
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/project",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/project.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "acme",
                name: "project",
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(linked);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(
          commands.flatMap((command) =>
            command.type === "thread.pull-request.sync"
              ? [{ threadId: command.threadId, branchPullRequest: command.branchPullRequest }]
              : [],
          ),
        ).toEqual(
          trigger === "unlinked-during-startup"
            ? []
            : [{ threadId: bystander.id, branchPullRequest: null }],
        );
        // Startup reads every thread once; a release rereads only the thread it clears.
        expect(fullReads).toBe(1);
      }),
  );
});
