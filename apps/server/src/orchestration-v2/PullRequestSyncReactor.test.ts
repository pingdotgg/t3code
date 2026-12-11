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
  type OrchestrationProjectShell,
  type PullRequestRef,
  type PullRequestStack,
  type PullRequestSummary,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";
import { type PullRequestTestThread } from "./testkit/pullRequestFixtures.ts";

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

function makeProject(id: ProjectId = PROJECT_ID): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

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

interface TestShellSnapshot {
  readonly snapshotSequence: number;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: ReadonlyArray<PullRequestTestThread>;
  readonly updatedAt: string;
}

function makeSnapshot(
  threads: ReadonlyArray<PullRequestTestThread>,
  snapshotSequence = 1,
): TestShellSnapshot {
  return {
    snapshotSequence,
    projects: [makeProject()],
    threads,
    updatedAt: NOW,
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
  readonly invalidate?: PullRequestService.PullRequestService["Service"]["invalidate"];
  readonly batchesReads?: (input: PullRequestRef) => boolean;
  readonly snapshot: TestShellSnapshot;
  readonly summary?: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestSummary, PullRequestService.PullRequestError>;
  readonly stack?: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestStack | null, PullRequestOperationError>;
  readonly onSync?: (command: SyncCommand) => Effect.Effect<unknown>;
}

const makeHarness = Effect.fn("makePullRequestSyncHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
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

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type === "thread.pull-request-link.sync") {
      return Ref.update(syncCommands, (recorded) => [...recorded, command]).pipe(
        Effect.andThen(options.onSync?.(command) ?? Effect.void),
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    if (command.type === "thread.pull-request.link") {
      return Ref.update(linkCommands, (recorded) => [...recorded, command]).pipe(
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    if (command.type === "thread.pull-request-watch.checks-reopen") {
      return Queue.offer(reopenCommands, command).pipe(
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    return Effect.die(new Error(`Unexpected command: ${command.type}`));
  };

  const layerDependencies = Layer.mergeAll(
    Layer.mock(PullRequestService.PullRequestService)({
      withSharedProjectReads: (effect) => effect,
      batchesReads: (input) => Effect.succeed(options.batchesReads?.(input) ?? true),
      summary,
      stack,
      invalidate: options.invalidate ?? (() => Effect.void),
      subscribeStateChanges: Effect.succeed(Stream.fromQueue(stateChanges)),
    }),
    Layer.mock(GitManager.GitManager)({
      subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (threadId) =>
        Queue.offer(snapshotReads, undefined).pipe(
          Effect.andThen(Ref.get(snapshots)),
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) =>
                  (threadId === undefined || thread.id === threadId) &&
                  thread.archivedAt === null &&
                  thread.pullRequests.length > 0,
              )
              .map((thread) => ({
                id: thread.id,
                projectId: thread.projectId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: thread.id,
                },
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt === null ? null : DateTime.makeUnsafe(thread.settledAt),
                pullRequests: thread.pullRequests,
              })),
          ),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getShellSnapshot: () =>
        Ref.update(shellSnapshotReads, (count) => count + 1).pipe(
          Effect.andThen(Effect.die(new Error("pull request sync must not read the shell"))),
        ),
      dispatch,
      streamDomainEvents: Stream.fromQueue(domainEvents),
    }),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );

  return {
    activation,
    snapshots,
    snapshotReads,
    shellSnapshotReads,
    syncCommands,
    linkCommands,
    reopenCommands,
    summaryCalls,
    stackCalls,
    domainEvents,
    stateChanges,
    layer: PullRequestSyncReactor.layer.pipe(Layer.provide(layerDependencies)),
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

function applySync(
  snapshot: TestShellSnapshot,
  commands: ReadonlyArray<SyncCommand>,
): TestShellSnapshot {
  return {
    ...snapshot,
    snapshotSequence: snapshot.snapshotSequence + 1,
    threads: snapshot.threads.map((thread) => ({
      ...thread,
      pullRequests: thread.pullRequests.map((link) => {
        const command = commands.findLast(
          (candidate) => candidate.threadId === thread.id && candidate.number === link.number,
        );
        return command === undefined
          ? link
          : { ...link, snapshot: command.snapshot, stack: command.stack };
      }),
    })),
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

const mergingSnapshot = () =>
  makeSnapshot([makeThread(MERGING_THREAD, { pullRequests: [makeLink(7, { state: "open" })] })]);

describe("PullRequestSyncReactor", () => {
  it.effect("snapshots an unsynced link once and writes it to the thread", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(42)] })]),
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
        snapshot: makeSnapshot([
          makeThread("one", { pullRequests: [makeLink(42)] }),
          makeThread("two", {
            pullRequests: [makeLink(42, null, { repository: "Owner/Repository" })],
          }),
        ]),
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
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(42)] })]),
        summary: (input) => Effect.succeed(makeSummary(input, { updatedAt: NOW })),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const firstSweep = yield* Ref.get(fixture.syncCommands);
        assert.strictEqual(firstSweep.length, 1);
        yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, firstSweep));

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
        snapshot: makeSnapshot([
          makeThread("one", {
            pullRequests: [makeLink(42, { mergeability: "conflicting" })],
          }),
        ]),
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
        snapshot: makeSnapshot([
          makeThread("merged", {
            pullRequests: [makeLink(1, { state: "merged", mergedAt: "2026-08-27T00:00:00.000Z" })],
          }),
        ]),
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
        snapshot: makeSnapshot([
          makeThread("agent", { pullRequests: [makeLink(7, { state: "open" })] }),
        ]),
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
        snapshot: makeSnapshot([]),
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
        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([
            makeThread("closed", { pullRequests: [makeLink(2, { state: "closed" })] }),
          ]),
        );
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

  it.effect("reads a settled thread's links once when it settles, then until unsettled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("settled", {
            settledOverride: "settled",
            settledAt: "2026-08-21T00:00:00.000Z",
            pullRequests: [
              makeLink(5, { state: "open" }),
              makeLink(6, { state: "closed" }),
              makeLink(7),
            ],
          }),
        ]),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        // This server has not read its open and unsynced links yet, so the first sweep does.
        assert.deepStrictEqual(
          (yield* Ref.getAndSet(fixture.summaryCalls, [])).map((call) => call.number).toSorted(),
          [5, 7],
        );

        const threadId = ThreadId.make("settled");
        const at = DateTime.makeUnsafe(NOW);
        yield* Queue.offer(fixture.domainEvents, {
          type: "thread.settled",
          id: EventId.make("event:settled"),
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: PROJECT_ID,
            title: "settled",
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: "settled",
            settledAt: at,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.getAndSet(fixture.summaryCalls, [])).map((call) => call.number).toSorted(),
          [5, 6],
        );
        for (let index = 0; index < 15; index += 1) yield* sweepAgain(fixture, reactor);
        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);

        yield* Ref.update(fixture.snapshots, (snapshot) => ({
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({
            ...thread,
            settledOverride: null,
            settledAt: null,
          })),
        }));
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
        snapshot: makeSnapshot([
          makeThread("merged", {
            ...settled,
            pullRequests: [makeLink(1, { state: "merged", mergedAt: "2026-08-27T00:00:00.000Z" })],
          }),
          makeThread("closed", {
            ...settled,
            pullRequests: [makeLink(2, { state: "closed", closedAt: NOW })],
          }),
          makeThread("queued", { ...settled, pullRequests: [makeLink(3, { state: "open" })] }),
        ]),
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

        yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, synced));
        yield* sweepFor(fixture, reactor, 60);
        assert.deepStrictEqual(yield* readNumbers, []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "reconciles a settled thread's open PR even when an active thread already holds its merged snapshot",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("active", {
              pullRequests: [makeLink(9, { state: "merged", mergedAt: NOW })],
            }),
            makeThread("settled", {
              settledOverride: "settled",
              settledAt: "2026-08-21T00:00:00.000Z",
              pullRequests: [makeLink(9, { state: "open" })],
            }),
          ]),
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

          yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, synced));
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
          snapshot: makeSnapshot([
            makeThread("settled", {
              settledOverride: "settled",
              settledAt: "2026-08-21T00:00:00.000Z",
              pullRequests: [makeLink(10, { state: "open" })],
            }),
          ]),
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

          yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, synced));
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
          snapshot: makeSnapshot([
            makeThread("active", {
              pullRequests: [makeLink(11, { state: "merged", mergedAt: null })],
            }),
          ]),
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
        snapshot: makeSnapshot([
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
        ]),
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
        snapshot: makeSnapshot([
          makeThread("failing", { pullRequests: [makeLink(7, { state: "open" })] }),
          makeThread("fine", { pullRequests: [makeLink(8)] }),
        ]),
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
            snapshot: makeSnapshot([makeThread("one", { pullRequests: [failingGitLabLink] })]),
            summary: (input) =>
              Ref.get(failing).pipe(
                Effect.flatMap((fails) =>
                  fails ? Effect.fail(gitLabCliFailure) : Effect.succeed(makeSummary(input)),
                ),
              ),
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
          snapshot: makeSnapshot([makeThread("one", { pullRequests: [failingGitLabLink] })]),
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

  it.effect.each(["gh pr merge 7 --squash 2>&1 | tail -3"])(
    "reads open links fresh only for a thread that ran `%s`",
    (mergeCommand) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<PullRequestSummary["state"]>("open");
        const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("agent", { pullRequests: [makeLink(7, { state: "open" })] }),
            makeThread("other", { pullRequests: [makeLink(9, { state: "open" })] }),
          ]),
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
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("agent", {
            pullRequests: [
              makeLink(7, { state: "open" }, { watch: { ...watch, checksPending: false } }),
            ],
          }),
          makeThread("unread", {
            pullRequests: [makeLink(8, { state: "open" }, { watch })],
          }),
        ]),
      });

      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        const agent = ThreadId.make("agent");
        yield* Queue.offerAll(fixture.domainEvents, [
          commandRan(agent, "git status && echo 'then git push'", undefined, "status"),
          // A watch that has not read its checks yet has no answer to forget.
          commandRan(ThreadId.make("unread"), "git push", undefined, "unread-push"),
          commandRan(agent, "cat <<'EOF' > /tmp/msg && git push\nmsg\nEOF", undefined, "heredoc"),
          commandRan(agent, "cd app && git -C . push --force-with-lease", undefined, "push"),
          commandRan(agent, '/bin/zsh -lc "gh stack submit --auto"', undefined, "stack"),
        ]);
        for (const item of ["heredoc", "push", "stack"]) {
          const command = yield* Queue.take(fixture.reopenCommands);
          assert.deepStrictEqual(
            [command.threadId, command.commandId],
            [agent, `server:pr-push-checks:agent:item:agent:${item}`],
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
      name: "a create piped from a heredoc that mentions an older pull request",
      input:
        "cat <<'EOF' | gh pr create --body-file -\nSupersedes https://github.com/owner/repository/pull/120\nbody with gh pr list\nEOF",
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [124],
    },
    {
      name: "a create chained after multiple heredocs on the opener line",
      input: "diff <<'A' <<-'B' && gh pr create --fill\nB\ngh pr list\nA\n\tgh pr list\n\tB",
      output: "https://github.com/owner/repository/pull/125",
      linked: [125],
    },
    {
      name: "a create after a here-string writes its body file",
      input:
        'base64 --decode <<<VXBkYXRlCg== > /tmp/body.md\ngh pr create --repo owner/another-repository --head feature --title "Update" --body-file /tmp/body.md',
      output: "https://github.com/owner/another-repository/pull/124",
      linked: [124],
    },
    {
      name: "an escaped < before a heredoc keeps its create as data",
      input: 'printf "%s\\n" "$PR_URL" \\<<<EOF\ngh pr create --fill\nEOF',
      output: "https://github.com/owner/repository/pull/124\n<",
      linked: [],
    },
    {
      name: "a read with no create",
      input: "gh pr view 124 --json url --jq .url",
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create command quoted in another program's query",
      input: `sqlite3 audit.db "select output from items where input like '%gh pr create%'"`,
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
    {
      name: "a create beside a command that lists other pull requests",
      input: "gh pr list --json url --jq '.[].url' && gh pr create --fill > /dev/null",
      output: "https://github.com/owner/repository/pull/120",
      linked: [],
    },
  ])("links what the command created: $name", ({ input, output, linked }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({ snapshot: mergingSnapshot() });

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
      const fixture = yield* makeHarness({ snapshot: mergingSnapshot() });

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
