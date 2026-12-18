import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command as OrchestrationCommand,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2AppThread,
  type PullRequestRef,
  type PullRequestStack,
  type PullRequestSummary,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
} from "../../testkit/PullRequestFixtures.ts";

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("sync-project");

type SyncCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.pull-request-link.sync" }
>;
type LinkCommand = Extract<OrchestrationCommand, { readonly type: "thread.pull-request.link" }>;
type ChecksReopenCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.pull-request-watch.checks-reopen" }
>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeThread(
  id: string,
  overrides: Partial<PullRequestTestThread> = {},
): PullRequestTestThread {
  return {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeLink(
  number: number,
  snapshot: Partial<ThreadPullRequestSnapshot> | null = null,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "owner/repository",
    number,
    url: `https://github.com/owner/repository/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      snapshot === null
        ? null
        : {
            state: "open",
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-08-27T00:00:00.000Z",
            syncedAt: "2026-08-27T00:00:00.000Z",
            ...snapshot,
          },
    stack: null,
    ...overrides,
  };
}

function toStoredThread(thread: PullRequestTestThread): OrchestrationV2AppThread {
  const createdAt = DateTime.makeUnsafe(thread.createdAt);
  const updatedAt = DateTime.makeUnsafe(thread.updatedAt);
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.modelSelection.instanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    pullRequests: thread.pullRequests,
    activeProviderThreadId: null,
    lineage: thread.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: thread.id,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt,
    updatedAt,
    archivedAt: thread.archivedAt === null ? null : DateTime.makeUnsafe(thread.archivedAt),
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt === null ? null : DateTime.makeUnsafe(thread.settledAt),
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeSummary(
  input: PullRequestRef,
  overrides: Partial<PullRequestSummary> = {},
): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://github.com/${input.repository}/pull/${input.number}`,
    state: "open",
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: "2026-08-27T00:00:00.000Z",
    ...overrides,
  };
}

interface HarnessOptions {
  readonly beforeThreadRead?: Effect.Effect<void>;
  readonly invalidate?: PullRequestService.PullRequestService["Service"]["invalidate"];
  readonly batchesReads?: (input: PullRequestRef) => boolean;
  readonly threads: ReadonlyArray<PullRequestTestThread>;
  readonly summary?: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestSummary, PullRequestService.PullRequestError>;
  readonly stack?: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestStack | null, PullRequestOperationError>;
  readonly onSync?: (command: SyncCommand) => Effect.Effect<unknown>;
}

const seedThreads = Effect.fn("seedPullRequestSyncThreads")(function* (
  threads: ReadonlyArray<PullRequestTestThread>,
) {
  if (threads.length === 0) return;
  const eventSink = yield* EventSink.EventSinkV2;
  const at = DateTime.makeUnsafe(NOW);
  for (const thread of threads) {
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:${thread.id}:created`),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: at,
          payload: toStoredThread(thread),
        },
      ],
    });
  }
});

const unsettleThread = Effect.fn("unsettlePullRequestSyncThread")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const current = yield* projections.getThread(threadId);
  const at = DateTime.makeUnsafe(NOW);
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`seed:${threadId}:unsettled`),
        type: "thread.unsettled",
        threadId,
        occurredAt: at,
        payload: { ...current, settledOverride: null, settledAt: null },
      },
    ],
  });
});

const makeHarness = Effect.fn("makePullRequestSyncHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshotReads = yield* Queue.unbounded<void>();
  const shellSnapshotReads = yield* Ref.make(0);
  const syncCommands = yield* Ref.make<ReadonlyArray<SyncCommand>>([]);
  const linkCommands = yield* Ref.make<ReadonlyArray<LinkCommand>>([]);
  const reopenCommands = yield* Queue.unbounded<ChecksReopenCommand>();
  const summaryCalls = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const stackCalls = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const stateChanges = yield* Queue.unbounded<ThreadPullRequestKey>();

  const summary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    Effect.gen(function* () {
      assert.strictEqual(readOptions?.recoverTransientFailure, false);
      yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
      return yield* options.summary?.(input) ?? Effect.succeed(makeSummary(input));
    });

  const stack: PullRequestService.PullRequestService["Service"]["stack"] = (input, readOptions) =>
    Effect.gen(function* () {
      assert.strictEqual(readOptions?.includeDetails, false);
      yield* Ref.update(stackCalls, (calls) => [...calls, input]);
      return yield* options.stack?.(input) ?? Effect.succeed(null);
    });

  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "pull-request-sync-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
  ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(SqlitePersistence.layerMemory));

  const decoratedProjections = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...projections,
        getThreadsWithPullRequests: (threadId) =>
          Queue.offer(snapshotReads, undefined).pipe(
            Effect.andThen(
              threadId === undefined ? Effect.void : (options.beforeThreadRead ?? Effect.void),
            ),
            Effect.andThen(projections.getThreadsWithPullRequests(threadId)),
          ),
      });
    }),
  ).pipe(Layer.provide(baseRuntime));

  const decoratedOrchestrator = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return Orchestrator.OrchestratorV2.of({
        ...orchestrator,
        getShellSnapshot: () =>
          Ref.update(shellSnapshotReads, (count) => count + 1).pipe(
            Effect.andThen(Effect.die(new Error("pull request sync must not read the shell"))),
          ),
        dispatch: (command) => {
          if (command.type === "thread.pull-request-link.sync") {
            return Ref.update(syncCommands, (recorded) => [...recorded, command]).pipe(
              Effect.andThen(options.onSync?.(command) ?? Effect.void),
              Effect.andThen(orchestrator.dispatch(command)),
            );
          }
          if (command.type === "thread.pull-request.link") {
            return Ref.update(linkCommands, (recorded) => [...recorded, command]).pipe(
              Effect.andThen(orchestrator.dispatch(command)),
            );
          }
          if (command.type === "thread.pull-request-watch.checks-reopen") {
            return Queue.offer(reopenCommands, command).pipe(
              Effect.andThen(orchestrator.dispatch(command)),
            );
          }
          return Effect.die(new Error(`Unexpected command: ${command.type}`));
        },
        streamDomainEvents: Stream.fromQueue(domainEvents),
      });
    }),
  ).pipe(Layer.provide(baseRuntime));

  const layerDependencies = Layer.mergeAll(
    baseRuntime,
    decoratedProjections,
    decoratedOrchestrator,
    pullRequestServiceTestLayer({
      withSharedProjectReads: (effect) => effect,
      batchesReads: (input) => Effect.succeed(options.batchesReads?.(input) ?? true),
      summary,
      stack,
      invalidate: options.invalidate ?? (() => Effect.void),
      subscribeStateChanges: Effect.succeed(Stream.fromQueue(stateChanges)),
    }),
    gitManagerTestLayer(),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );

  const seededReactor = Layer.effectDiscard(seedThreads(options.threads)).pipe(
    Layer.provideMerge(PullRequestSyncReactor.layer),
    Layer.provideMerge(layerDependencies),
  );

  return {
    activation,
    snapshotReads,
    shellSnapshotReads,
    syncCommands,
    linkCommands,
    reopenCommands,
    summaryCalls,
    stackCalls,
    domainEvents,
    stateChanges,
    layer: seededReactor,
  };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const startAndSweep = Effect.fn("startPullRequestSyncHarness")(function* (fixture: Harness) {
  const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
  yield* reactor.start();
  yield* Deferred.succeed(fixture.activation, undefined);
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
  return reactor;
});

const sweepAgain = Effect.fn("sweepPullRequestSyncHarness")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
) {
  yield* TestClock.adjust("1 minute");
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
});

const sweepFor = Effect.fn("sweepPullRequestSyncHarnessFor")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
  minutes: number,
) {
  for (let minute = 0; minute < minutes; minute++) yield* sweepAgain(fixture, reactor);
});

const failingGitLabLink = makeLink(13, null, {
  host: "gitlab.com",
  url: "https://gitlab.com/owner/repository/-/merge_requests/13",
});

const gitLabCliFailure = new PullRequestOperationError({
  operation: "summary",
  detail: "GitLab CLI command failed",
});

function runUpdated(
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
): OrchestrationV2DomainEvent {
  const runId = RunId.make(`run:${threadId}:1`);
  const at = DateTime.makeUnsafe(NOW);
  return {
    type: "run.updated",
    id: EventId.make(`event:${threadId}:${status}`),
    threadId,
    runId,
    occurredAt: at,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${threadId}:1`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

function commandRan(
  threadId: ThreadId,
  input: string,
  output?: string,
  name = "command",
): OrchestrationV2DomainEvent {
  const runId = RunId.make(`run:${threadId}:1`);
  const at = DateTime.makeUnsafe(NOW);
  return {
    type: "turn-item.updated",
    id: EventId.make(`event:${threadId}:${name}`),
    threadId,
    runId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`item:${threadId}:${name}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "command_execution",
      input,
      ...(output === undefined ? {} : { output }),
    },
  };
}

/** A thread with an open pull request whose merge command marks the end of earlier events. */
const MERGING_THREAD = ThreadId.make("merging");

/** The link commands `events` dispatch, read once the reactor has handled them all. */
const linksFrom = Effect.fn("linksFrom")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  yield* Ref.set(fixture.linkCommands, []);
  yield* Queue.offerAll(fixture.domainEvents, [
    ...events,
    commandRan(MERGING_THREAD, "gh pr merge 7", undefined, "merge"),
  ]);
  yield* Queue.take(fixture.snapshotReads);
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
  return yield* Ref.get(fixture.linkCommands);
});

const mergingThreads = () => [
  makeThread(MERGING_THREAD, { pullRequests: [makeLink(7, { state: "open" })] }),
  makeThread("delegated-child"),
  makeThread("agent"),
];

describe("PullRequestSyncReactor", () => {
  it.effect("drains domain events while a missing link lookup is blocked", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("missing");
      const link = makeLink(7);
      const release = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        threads: [makeThread(threadId, { pullRequests: [link] })],
        summary: () =>
          Effect.fail(
            new PullRequestOperationError({
              operation: "summary",
              reason: "not-found",
              detail: "missing",
            }),
          ),
        beforeThreadRead: Deferred.await(release),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Queue.offer(fixture.domainEvents, {
          type: "thread.pull-request-link-updated",
          threadId,
          id: EventId.make("missing-link"),
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: link,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.offerAll(
          fixture.domainEvents,
          Array.from({ length: 64 }, () => runUpdated(threadId, "running")),
        );
        yield* TestClock.adjust(0);
        const queued = yield* Queue.size(fixture.domainEvents);
        yield* Deferred.succeed(release, undefined);
        yield* reactor.drain;
        assert.equal(queued, 0);
        assert.lengthOf(yield* Ref.get(fixture.summaryCalls), 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("snapshots an unsynced link once and writes it to the thread", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        threads: [makeThread("one", { pullRequests: [makeLink(42)] })],
        summary: (input) => Effect.succeed(makeSummary(input, { title: "Ship it", isDraft: true })),
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);

        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), [
          {
            projectId: PROJECT_ID,
            host: "github.com",
            repository: "owner/repository",
            number: 42,
          },
        ]);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map(({ commandId: _, ...rest }) => rest),
          [
            {
              type: "thread.pull-request-link.sync",
              threadId: ThreadId.make("one"),
              host: "github.com",
              repository: "owner/repository",
              number: 42,
              snapshot: {
                state: "open",
                title: "Ship it",
                headBranch: "feature",
                baseBranch: "main",
                isDraft: true,
                updatedAt: "2026-08-27T00:00:00.000Z",
                syncedAt: NOW,
                closedAt: null,
                mergedAt: null,
              },
              stack: null,
            },
          ],
        );
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
        assert.strictEqual(yield* Ref.get(fixture.shellSnapshotReads), 0);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("asks the host once for a pull request shared by two threads in one project", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        threads: [
          makeThread("one", { pullRequests: [makeLink(42)] }),
          makeThread("two", {
            pullRequests: [makeLink(42, null, { repository: "Owner/Repository" })],
          }),
        ],
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);

        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
        const commands = yield* Ref.get(fixture.syncCommands);
        assert.deepStrictEqual(
          commands
            .map((command) => [command.threadId, command.repository] as const)
            .sort((left, right) => left[0].localeCompare(right[0])),
          [
            [ThreadId.make("one"), "owner/repository"],
            [ThreadId.make("two"), "Owner/Repository"],
          ],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("dispatches nothing when the host snapshot is unchanged", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        threads: [makeThread("one", { pullRequests: [makeLink(42)] })],
        summary: (input) => Effect.succeed(makeSummary(input, { updatedAt: NOW })),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const firstSweep = yield* Ref.get(fixture.syncCommands);
        assert.strictEqual(firstSweep.length, 1);

        yield* sweepAgain(fixture, reactor);

        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
        assert.strictEqual((yield* Ref.get(fixture.syncCommands)).length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps the known mergeability while the host recomputes it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const answers = yield* Ref.make<ReadonlyArray<"unknown" | "mergeable">>([
        "unknown",
        "mergeable",
      ]);
      const fixture = yield* makeHarness({
        threads: [
          makeThread("one", {
            pullRequests: [makeLink(42, { mergeability: "conflicting" })],
          }),
        ],
        summary: (input) =>
          Ref.modify(answers, ([next = "mergeable", ...rest]) => [
            makeSummary(input, { mergeability: next }),
            rest,
          ]),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.deepStrictEqual(yield* Ref.get(fixture.syncCommands), []);

        // An unchanged old PR uses main's five-minute quiet polling cadence.
        yield* TestClock.adjust("5 minutes");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        const commands = yield* Ref.get(fixture.syncCommands);
        assert.deepStrictEqual(
          commands.map((command) => command.snapshot.mergeability),
          ["mergeable"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("stops asking the host once a pull request is merged", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        threads: [
          makeThread("merged", {
            pullRequests: [makeLink(1, { state: "merged", mergedAt: "2026-08-27T00:00:00.000Z" })],
          }),
        ],
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* sweepAgain(fixture, reactor);

        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);
        assert.deepStrictEqual(yield* Ref.get(fixture.syncCommands), []);

        yield* reactor.requestSync({
          host: "github.com",
          repository: "owner/repository",
          number: 1,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number),
          [1],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("syncs a pull request a reader saw merge without waiting for the sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const state = yield* Ref.make<PullRequestSummary["state"]>("open");
      const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
      const fixture = yield* makeHarness({
        threads: [makeThread("agent", { pullRequests: [makeLink(7, { state: "open" })] })],
        summary: (input) =>
          Ref.get(state).pipe(
            Effect.map((current) =>
              makeSummary(input, current === "merged" ? { state: current, mergedAt: NOW } : {}),
            ),
          ),
        invalidate: ({ reference }) =>
          Ref.update(invalidated, (numbers) => [...numbers, reference?.number ?? -1]),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Ref.set(state, "merged");

        yield* Queue.offer(fixture.stateChanges, {
          host: "github.com",
          repository: "owner/repository",
          number: 7,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(yield* Ref.get(invalidated), [7]);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map((command) => command.snapshot.state),
          ["merged"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("preserves a refresh requested while an older host read is in flight", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const fixture = yield* makeHarness({
        threads: [],
        summary: (input) =>
          Effect.gen(function* () {
            calls += 1;
            if (calls === 1) {
              yield* Deferred.succeed(reading, undefined);
              yield* Deferred.await(release);
            }
            return makeSummary(input, { state: calls === 1 ? "closed" : "open" });
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* seedThreads([
          makeThread("closed", { pullRequests: [makeLink(2, { state: "closed" })] }),
        ]);
        const key = { host: "github.com", repository: "owner/repository", number: 2 };
        yield* reactor.requestSync(key);
        yield* Deferred.await(reading);
        yield* reactor.requestSync(key);
        yield* Deferred.succeed(release, undefined);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        assert.strictEqual((yield* Ref.get(fixture.syncCommands)).at(-1)?.snapshot.state, "open");
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("refreshes open and closed links at settlement and slows polling until unsettled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const settledThread = makeThread("settled", {
        settledOverride: "settled",
        settledAt: "2026-08-21T00:00:00.000Z",
        pullRequests: [
          makeLink(5, { state: "open" }),
          makeLink(6, { state: "closed" }),
          makeLink(7),
        ],
      });
      const fixture = yield* makeHarness({
        threads: [settledThread],
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        // This server has not read its open and unsynced links yet, so the first sweep does.
        assert.deepStrictEqual(
          (yield* Ref.getAndSet(fixture.summaryCalls, [])).map((call) => call.number).toSorted(),
          [5, 7],
        );

        const threadId = settledThread.id;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const synced = yield* projections.getThread(threadId);
        assert.strictEqual(
          synced.pullRequests?.find((link) => link.number === 7)?.snapshot?.state,
          "open",
        );

        const at = DateTime.makeUnsafe(NOW);
        yield* Queue.offer(fixture.domainEvents, {
          type: "thread.settled",
          id: EventId.make("event:settled"),
          threadId,
          occurredAt: at,
          payload: { ...synced, updatedAt: at, settledAt: at },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.getAndSet(fixture.summaryCalls, [])).map((call) => call.number).toSorted(),
          [5, 6, 7],
        );
        yield* sweepFor(fixture, reactor, 15);
        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);

        yield* unsettleThread(settledThread.id);
        yield* sweepAgain(fixture, reactor);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number).toSorted(),
          [5, 6, 7],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads a settled thread's open pull request on the slow cadence until it merges", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const state = yield* Ref.make<PullRequestSummary["state"]>("open");
      const settled = {
        settledOverride: "settled",
        settledAt: "2026-08-21T00:00:00.000Z",
      } as const;
      const fixture = yield* makeHarness({
        threads: [
          makeThread("merged", {
            ...settled,
            pullRequests: [makeLink(1, { state: "merged", mergedAt: "2026-08-27T00:00:00.000Z" })],
          }),
          makeThread("closed", {
            ...settled,
            pullRequests: [makeLink(2, { state: "closed", closedAt: NOW })],
          }),
          makeThread("queued", { ...settled, pullRequests: [makeLink(3, { state: "open" })] }),
        ],
        summary: (input) =>
          Ref.get(state).pipe(
            Effect.map((current) =>
              makeSummary(input, current === "merged" ? { state: current, mergedAt: NOW } : {}),
            ),
          ),
      });
      const readNumbers = Effect.map(Ref.getAndSet(fixture.summaryCalls, []), (calls) =>
        calls.map((call) => call.number),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.deepStrictEqual(yield* readNumbers, [3]);

        yield* sweepFor(fixture, reactor, 29);
        assert.deepStrictEqual(yield* readNumbers, []);

        yield* Ref.set(state, "merged");
        yield* sweepAgain(fixture, reactor);
        assert.deepStrictEqual(yield* readNumbers, [3]);
        const synced = yield* Ref.get(fixture.syncCommands);
        assert.deepStrictEqual(
          synced.map((command) => [command.number, command.snapshot.state]),
          [[3, "merged"]],
        );

        yield* sweepFor(fixture, reactor, 60);
        assert.deepStrictEqual(yield* readNumbers, []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not sweep a link an idle side chat inherited from its settled parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const parentId = ThreadId.make("parent");
      const inherited = makeLink(9, { state: "closed", closedAt: NOW });
      const fixture = yield* makeHarness({
        threads: [
          makeThread("parent", {
            settledOverride: "settled",
            settledAt: "2026-08-21T00:00:00.000Z",
            pullRequests: [inherited],
          }),
          makeThread("side-chat", {
            createdAt: "2026-08-15T00:00:00.000Z",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "fork",
              rootThreadId: parentId,
              sideChat: true,
            },
            pullRequests: [inherited],
          }),
        ],
        summary: (input) =>
          Effect.fail(
            new PullRequestOperationError({
              operation: "summary",
              detail: `pull request ${input.number} not found`,
              reason: "not-found",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* sweepFor(fixture, reactor, 60);
        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "reconciles a settled thread's open PR even when an active thread already holds its merged snapshot",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fixture = yield* makeHarness({
          threads: [
            makeThread("active", {
              pullRequests: [makeLink(9, { state: "merged", mergedAt: NOW })],
            }),
            makeThread("settled", {
              settledOverride: "settled",
              settledAt: "2026-08-21T00:00:00.000Z",
              pullRequests: [makeLink(9, { state: "open" })],
            }),
          ],
          summary: (input) =>
            Effect.succeed(makeSummary(input, { state: "merged", mergedAt: NOW })),
        });
        const readNumbers = Effect.map(Ref.getAndSet(fixture.summaryCalls, []), (calls) =>
          calls.map((call) => call.number),
        );

        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          assert.deepStrictEqual(yield* readNumbers, [9]);
          const synced = yield* Ref.get(fixture.syncCommands);
          assert.deepStrictEqual(
            synced.map((command) => [command.threadId, command.number, command.snapshot.state]),
            [[ThreadId.make("settled"), 9, "merged"]],
          );

          yield* sweepFor(fixture, reactor, 60);
          assert.deepStrictEqual(yield* readNumbers, []);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect(
    "persists a settled thread's merged snapshot and avoids hot-looping when stack lookup fails",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fixture = yield* makeHarness({
          threads: [
            makeThread("settled", {
              settledOverride: "settled",
              settledAt: "2026-08-21T00:00:00.000Z",
              pullRequests: [makeLink(10, { state: "open" })],
            }),
          ],
          summary: (input) =>
            Effect.succeed(makeSummary(input, { state: "merged", mergedAt: NOW })),
          stack: () =>
            Effect.fail(
              new PullRequestOperationError({
                operation: "stack",
                detail: "stack lookup unavailable",
              }),
            ),
        });
        const readNumbers = Effect.map(Ref.getAndSet(fixture.summaryCalls, []), (calls) =>
          calls.map((call) => call.number),
        );

        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          assert.deepStrictEqual(yield* readNumbers, [10]);
          const synced = yield* Ref.get(fixture.syncCommands);
          assert.deepStrictEqual(
            synced.map((command) => [command.threadId, command.number, command.snapshot.state]),
            [[ThreadId.make("settled"), 10, "merged"]],
          );

          yield* sweepFor(fixture, reactor, 60);
          assert.deepStrictEqual(yield* readNumbers, []);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect(
    "defers saving a newly supplied mergedAt on an active thread until stack lookup recovers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const stackFails = yield* Ref.make(true);
        const stack: PullRequestStack = {
          id: "stack-recover",
          number: 11,
          url: "https://github.com/owner/repository/stack/11",
          base: "main",
          layers: [
            { number: 11, headBranch: "layer-1", state: "merged" },
            { number: 12, headBranch: "layer-2", state: "open" },
          ],
        };
        const fixture = yield* makeHarness({
          threads: [
            makeThread("active", {
              pullRequests: [makeLink(11, { state: "merged", mergedAt: null })],
            }),
          ],
          summary: (input) =>
            Effect.succeed(makeSummary(input, { state: "merged", mergedAt: NOW })),
          stack: () =>
            Ref.get(stackFails).pipe(
              Effect.flatMap((fail) =>
                fail
                  ? Effect.fail(
                      new PullRequestOperationError({
                        operation: "stack",
                        detail: "temporary stack outage",
                      }),
                    )
                  : Effect.succeed(stack),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          assert.deepStrictEqual(yield* Ref.get(fixture.syncCommands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.linkCommands), []);

          yield* Ref.set(stackFails, false);
          yield* sweepAgain(fixture, reactor);
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.linkCommands)).map((command) => command.number),
            [12],
          );
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.syncCommands)).map((command) => [
              command.number,
              command.snapshot.mergedAt,
            ]),
            [[11, NOW]],
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("still sweeps links a side chat watches or added after its parent settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const parentId = ThreadId.make("parent");
      const watch = {
        startedAt: NOW,
        headSha: "aaaaaaaaaa",
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: NOW,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const fixture = yield* makeHarness({
        threads: [
          makeThread("parent", {
            settledOverride: "settled",
            settledAt: "2026-08-21T00:00:00.000Z",
            pullRequests: [makeLink(9), makeLink(10, { state: "closed", closedAt: NOW })],
          }),
          makeThread("side-chat", {
            createdAt: "2026-08-15T00:00:00.000Z",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "fork",
              rootThreadId: parentId,
              sideChat: true,
            },
            pullRequests: [
              makeLink(9, null, { watch }),
              makeLink(10),
              makeLink(11, null, { linkedAt: "2026-08-16T00:00:00.000Z" }),
            ],
          }),
        ],
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls))
            .map((call) => call.number)
            .toSorted((a, b) => a - b),
          [9, 11],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("auto-links missing native stack layers on active threads only", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const stack: PullRequestStack = {
        id: "stack-1",
        number: 42,
        url: "https://github.com/owner/repository/stack/1",
        base: "main",
        layers: [
          { number: 41, headBranch: "layer-1", state: "merged" },
          { number: 42, headBranch: "layer-2", state: "open" },
          { number: 43, headBranch: "layer-3", state: "open" },
        ],
      };
      const fixture = yield* makeHarness({
        threads: [
          makeThread("one", {
            pullRequests: [
              makeLink(42),
              makeLink(41, { state: "merged" }, { source: "stack-dismissed" }),
            ],
          }),
          makeThread("settled", {
            settledOverride: "settled",
            settledAt: "2026-08-21T00:00:00.000Z",
            pullRequests: [makeLink(42)],
          }),
        ],
        stack: () => Effect.succeed(stack),
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);

        const syncCommands = yield* Ref.get(fixture.syncCommands);
        assert.deepStrictEqual(
          syncCommands.map((command) => [command.threadId, command.stack] as const),
          [
            [ThreadId.make("one"), { kind: "native", ...stack }],
            [ThreadId.make("settled"), { kind: "native", ...stack }],
          ],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.linkCommands)).map(({ commandId: _, ...rest }) => rest),
          [
            {
              type: "thread.pull-request.link",
              threadId: ThreadId.make("one"),
              host: "github.com",
              repository: "owner/repository",
              number: 43,
              url: "https://github.com/owner/repository/pull/43",
              source: "stack",
            },
          ],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps existing snapshots and continues when the host fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        threads: [
          makeThread("failing", { pullRequests: [makeLink(7, { state: "open" })] }),
          makeThread("fine", { pullRequests: [makeLink(8)] }),
        ],
        summary: (input) =>
          input.number === 7
            ? Effect.fail(
                new PullRequestOperationError({ operation: "summary", detail: "host down" }),
              )
            : Effect.succeed(makeSummary(input)),
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map((command) => command.number),
          [8],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "caps the failed-read backoff at the slow cadence and restarts it after a success",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const failing = yield* Ref.make(true);
          const fixture = yield* makeHarness({
            threads: [makeThread("one", { pullRequests: [failingGitLabLink] })],
            summary: (input) =>
              Effect.gen(function* () {
                if (yield* Ref.get(failing)) return yield* gitLabCliFailure;
                const now = yield* DateTime.now;
                return makeSummary(input, { updatedAt: DateTime.formatIso(now) });
              }),
          });
          yield* Effect.gen(function* () {
            const reactor = yield* startAndSweep(fixture);
            const readMinutes = [0];
            const sweepMinutes = Effect.fnUntraced(function* (from: number, to: number) {
              for (let minute = from; minute <= to; minute++) {
                const before = (yield* Ref.get(fixture.summaryCalls)).length;
                yield* sweepAgain(fixture, reactor);
                if ((yield* Ref.get(fixture.summaryCalls)).length > before)
                  readMinutes.push(minute);
              }
            });

            yield* sweepMinutes(1, 60);
            assert.deepStrictEqual(readMinutes, [0, 1, 3, 7, 15, 30, 45, 60]);

            yield* Ref.set(failing, false);
            yield* sweepMinutes(61, 75);
            yield* Ref.set(failing, true);
            readMinutes.length = 0;
            yield* sweepMinutes(76, 80);
            assert.deepStrictEqual(readMinutes, [76, 77, 79]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect("reads a backed-off link at once when a refresh asks, then keeps backing off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fixture = yield* makeHarness({
          threads: [makeThread("one", { pullRequests: [failingGitLabLink] })],
          summary: () => Effect.fail(gitLabCliFailure),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          yield* sweepFor(fixture, reactor, 4);
          const backedOffReads = (yield* Ref.get(fixture.summaryCalls)).length;

          yield* reactor.requestSync(failingGitLabLink);
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, backedOffReads + 1);

          // The refresh failed at minute 4 with the backoff doubled to 8 minutes.
          yield* sweepFor(fixture, reactor, 7);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, backedOffReads + 1);
          yield* sweepAgain(fixture, reactor);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, backedOffReads + 2);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect("reads open links fresh only for a thread that ran a merge command", () =>
    Effect.gen(function* () {
      const mergeCommand = "gh pr merge 7 --squash 2>&1 | tail -3";
      yield* TestClock.setTime(Date.parse(NOW));
      const state = yield* Ref.make<PullRequestSummary["state"]>("open");
      const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
      const fixture = yield* makeHarness({
        threads: [
          makeThread("agent", { pullRequests: [makeLink(7, { state: "open" })] }),
          makeThread("other", { pullRequests: [makeLink(9, { state: "open" })] }),
        ],
        summary: (input) =>
          Ref.get(state).pipe(
            Effect.map((current) =>
              makeSummary(input, current === "merged" ? { state: current, mergedAt: NOW } : {}),
            ),
          ),
        invalidate: ({ reference }) =>
          Ref.update(invalidated, (numbers) => [...numbers, reference?.number ?? -1]),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Ref.set(state, "merged");
        yield* Ref.set(fixture.summaryCalls, []);

        yield* Queue.offerAll(fixture.domainEvents, [
          commandRan(ThreadId.make("other"), "gh pr view 9"),
          runUpdated(ThreadId.make("other"), "completed"),
          commandRan(ThreadId.make("agent"), mergeCommand),
          runUpdated(ThreadId.make("agent"), "completed"),
        ]);
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(yield* Ref.get(invalidated), [7]);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number),
          [7],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map((command) => [
            command.number,
            command.snapshot.state,
          ]),
          [[7, "merged"]],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reopens a watch's checks when its thread's agent pushes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const watch = {
        startedAt: NOW,
        headSha: "aaaaaaaaaa",
        failedChecks: [],
        passed: true,
        passedChecks: ["test"],
        remarksThrough: NOW,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const watchedLink = makeLink(
        7,
        { state: "open" },
        { watch: { ...watch, checksPending: false } },
      );
      const fixture = yield* makeHarness({
        threads: [
          makeThread("agent-heredoc", { pullRequests: [watchedLink] }),
          makeThread("agent-push", { pullRequests: [watchedLink] }),
          makeThread("agent-stack", { pullRequests: [watchedLink] }),
          makeThread("unread", {
            pullRequests: [makeLink(8, { state: "open" }, { watch })],
          }),
        ],
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        const agentHeredoc = ThreadId.make("agent-heredoc");
        const agentPush = ThreadId.make("agent-push");
        const agentStack = ThreadId.make("agent-stack");
        yield* Queue.offerAll(fixture.domainEvents, [
          commandRan(agentHeredoc, "git status && echo 'then git push'", undefined, "status"),
          commandRan(ThreadId.make("unread"), "git push", undefined, "unread-push"),
          commandRan(
            agentHeredoc,
            "cat <<'EOF' > /tmp/msg && git push\nmsg\nEOF",
            undefined,
            "heredoc",
          ),
          commandRan(agentPush, "cd app && git -C . push --force-with-lease", undefined, "push"),
          commandRan(agentStack, '/bin/zsh -lc "gh stack submit --auto"', undefined, "stack"),
        ]);
        for (const [threadId, item] of [
          [ThreadId.make("unread"), "unread-push"],
          [agentHeredoc, "heredoc"],
          [agentPush, "push"],
          [agentStack, "stack"],
        ] as const) {
          const command = yield* Queue.take(fixture.reopenCommands);
          assert.isTrue(command.afterPush);
          assert.deepStrictEqual(
            [command.threadId, command.commandId],
            [threadId, `server:pr-push-checks:${threadId}:item:${threadId}:${item}`],
          );
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    {
      name: "a plain create",
      input:
        'gh pr create --base main --head feature --title "fix: 7 things" --body-file /tmp/body.md',
      output: "https://github.com/owner/repository/pull/124\n",
      linked: [124],
    },
    {
      name: "a Codex shell wrapper after a push",
      input: '/bin/zsh -lc "git push -u origin feature 2>&1 | tail -2 && gh pr create --fill"',
      output: [
        "remote: Create a pull request for 'feature' on GitHub by visiting:",
        "remote:      https://github.com/owner/repository/pull/new/feature",
        "https://github.com/owner/repository/pull/124",
      ].join("\n"),
      linked: [124],
    },
    {
      name: "an older pull request read in the same command",
      input: "gh pr view 120 --json url --jq .url && gh pr create --fill",
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [124],
    },
    {
      name: "a GitLab merge request",
      input: "glab mr create --fill --yes",
      output:
        "!3 Fix the thing (feature)\n https://gitlab.com/owner/repository/-/merge_requests/3\n",
      linked: [3],
    },
    {
      name: "a create whose quoted heredoc body has a lone quote and mentions a listing command",
      input:
        'gh pr create --title "x" --body "$(cat <<\'EOF\'\nA 5" margin; see gh pr status\nuses gh api\nEOF\n)"',
      output: "https://github.com/owner/repository/pull/42",
      linked: [42],
    },
    {
      name: "a read with no create",
      input: "gh pr view 124 --json url --jq .url",
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "more URLs than create commands",
      input: "gh pr view --json url --jq .url && gh pr create --fill",
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [],
    },
  ])("links what the command created: $name", ({ input, output, linked }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({ threads: mergingThreads() });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const child = ThreadId.make("delegated-child");
        const links = yield* linksFrom(fixture, reactor, [commandRan(child, input, output)]);

        assert.deepStrictEqual(
          links.map((command) => [command.threadId, command.number, command.source]),
          linked.map((number) => [child, number, "created"]),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("links a created pull request once its command settles, with one command id", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({ threads: mergingThreads() });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const settled = commandRan(
          ThreadId.make("agent"),
          "gh pr create --fill",
          "https://github.com/owner/repository/pull/124",
        );
        assert.strictEqual(settled.type, "turn-item.updated");
        if (settled.type !== "turn-item.updated") return;

        const links = yield* linksFrom(fixture, reactor, [
          { ...settled, payload: { ...settled.payload, status: "running" } },
          settled,
          settled,
        ]);

        assert.deepStrictEqual(
          links.map((command) => command.number),
          [124, 124],
        );
        assert.strictEqual(links[0]!.commandId, links[1]!.commandId);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});
