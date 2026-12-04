import * as NodeV8 from "node:v8";

import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  PullRequestUnavailableError,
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
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";
import { resolveThreadPullRequestChains } from "../sourceControl/threadPullRequests.ts";
import { type PullRequestTestThread, v2PullRequestThread } from "./testkit/pullRequestFixtures.ts";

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

const missingSummary = Effect.fail(
  new PullRequestOperationError({
    operation: "summary",
    detail: "Pull request not found",
    reason: "not-found",
  }),
);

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

const stackLayer = (number: number) => ({
  number,
  headBranch: `layer-${number}`,
  state: "open" as const,
});

/**
 * Stack 80 starts as #18 and #20; `grow` pushes #83 on top. `cachedRead` behaves like
 * `PullRequestReadCache`: a read is kept for 60 s and invalidating the reference drops it.
 */
function makeGrowingStack() {
  let layers = [stackLayer(18), stackLayer(20)];
  const entries = new Map<number, { readonly layers: typeof layers; expiresAt: number }>();
  const invalidated: Array<number> = [];
  const stackOf = (stackLayers: typeof layers): PullRequestStack => ({
    id: "stack-80",
    number: 80,
    url: "https://github.com/owner/repository/stack/80",
    base: "main",
    layers: stackLayers,
  });
  return {
    invalidated,
    grow: () => {
      layers = [...layers, stackLayer(83)];
    },
    read: () => Effect.sync(() => stackOf(layers)),
    invalidate: (({ reference }) =>
      Effect.sync(() => {
        invalidated.push(reference?.number ?? -1);
        entries.delete(reference?.number ?? -1);
      })) satisfies PullRequestService.PullRequestService["Service"]["invalidate"],
    cachedRead: (input: PullRequestRef) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          let entry = entries.get(input.number);
          if (entry === undefined || entry.expiresAt <= now) {
            entry = { layers, expiresAt: now + 60_000 };
            entries.set(input.number, entry);
          }
          return stackOf(entry.layers);
        }),
      ),
  };
}

const applyRecordedSyncs = (fixture: Harness) =>
  Ref.get(fixture.syncCommands).pipe(
    Effect.flatMap((commands) =>
      Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, commands)),
    ),
  );

const linkPullRequest83 = (fixture: Harness) =>
  Ref.update(fixture.snapshots, (snapshot) => ({
    ...snapshot,
    threads: snapshot.threads.map((thread) => ({
      ...thread,
      pullRequests: [...thread.pullRequests, makeLink(83)],
    })),
  }));

const storedStackLayers = (fixture: Harness) =>
  Ref.get(fixture.snapshots).pipe(
    Effect.map((snapshot) =>
      snapshot.threads[0]!.pullRequests.map((link) => [
        link.number,
        link.stack?.layers.map((layer) => layer.number),
      ]),
    ),
  );

const requestAndApply = Effect.fn("requestPullRequestSyncHarness")(function* (
  fixture: Harness,
  reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"],
  number: number,
) {
  yield* reactor.requestSync({ host: "github.com", repository: "owner/repository", number });
  yield* Queue.take(fixture.snapshotReads);
  yield* reactor.drain;
  yield* applyRecordedSyncs(fixture);
});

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
  it.effect("lets a finished sweep's links go while a cache keeps the fiber that read them", () =>
    Effect.gen(function* () {
      class SweptLink {
        readonly swept = true;
      }
      // Like PullRequestReadCache's revisions: a lookup fiber, kept for good, forked from the reader.
      const kept = yield* Cache.makeWith(() => Effect.void, {
        capacity: 1,
        timeToLive: () => Duration.infinity,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        summary: (input) => Cache.get(kept, undefined).pipe(Effect.as(makeSummary(input))),
      });
      yield* Ref.set(
        fixture.snapshots,
        makeSnapshot(
          Array.from({ length: 30 }, (_, index) =>
            makeThread(`thread-${index}`, {
              pullRequests: [Object.assign(new SweptLink(), makeLink(7))],
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        assert.strictEqual((yield* Ref.get(fixture.syncCommands)).length, 30);
        yield* Ref.set(fixture.snapshots, makeSnapshot([]));

        assert.strictEqual(NodeV8.queryObjects(SweptLink, { format: "count" }), 0);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("retries a failed stack read after the summary becomes terminal", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      let attempts = 0;
      const nativeStack: PullRequestStack = {
        id: "stack",
        number: 7,
        url: "https://github.com/owner/repository/stacks/7",
        base: "main",
        layers: [{ number: 7, headBranch: "feature", state: "merged" }],
      };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(7)] })]),
        summary: (input) => Effect.succeed(makeSummary(input, { state: "merged", mergedAt: NOW })),
        stack: () =>
          ++attempts === 1
            ? Effect.fail(
                new PullRequestOperationError({
                  operation: "stack",
                  detail: "temporary failure",
                }),
              )
            : Effect.succeed(nativeStack),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const commands = yield* Ref.get(fixture.syncCommands);
        yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, commands));
        yield* sweepAgain(fixture, reactor);
        assert.strictEqual(attempts, 2);
        assert.deepStrictEqual((yield* Ref.get(fixture.syncCommands)).at(-1)?.stack, {
          kind: "native",
          ...nativeStack,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("explicit refresh reads a changed stack even when its PR summary is unchanged", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(7, {})] })]),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 0);
        yield* reactor.requestSync({
          host: "github.com",
          repository: "owner/repository",
          number: 7,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("syncs a rebase blocker even when the PR timestamp is unchanged", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const required = yield* Ref.make(false);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([makeThread("rebase", { pullRequests: [makeLink(7)] })]),
          summary: (input) =>
            Ref.get(required).pipe(
              Effect.map((rebaseRequired) => makeSummary(input, { rebaseRequired })),
            ),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          yield* applyRecordedSyncs(fixture);
          yield* Ref.set(required, true);
          yield* reactor.requestSync({
            host: "github.com",
            repository: "owner/repository",
            number: 7,
          });
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          const commands = yield* Ref.get(fixture.syncCommands);
          assert.equal(commands.length, 2);
          assert.equal(commands[0]?.snapshot?.rebaseRequired, false);
          assert.equal(commands[1]?.snapshot?.rebaseRequired, true);
          assert.equal(commands[0]?.snapshot?.updatedAt, commands[1]?.snapshot?.updatedAt);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect("snapshots an unsynced link once and writes it to the thread", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(42)] })]),
        summary: (input) =>
          Effect.succeed(
            makeSummary(input, {
              title: "Ship it",
              isDraft: true,
              createdAt: "2026-08-26T00:00:00.000Z",
            }),
          ),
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
                createdAt: "2026-08-26T00:00:00.000Z",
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

  it.effect.each(["summary", "stack"] as const)(
    "isolates a failed project %s refresh and retries it after the other project succeeds",
    (operation) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const otherProject = ProjectId.make("other-project");
        const link = makeLink(42, { state: "merged", mergedAt: NOW });
        let failing = true;
        const failure = new PullRequestOperationError({ operation, detail: "checkout missing" });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("failing", { pullRequests: [link] }),
            makeThread("healthy", { projectId: otherProject, pullRequests: [link] }),
            makeThread("same-project", { projectId: otherProject, pullRequests: [link] }),
          ]),
          summary: (input) =>
            failing && input.projectId === PROJECT_ID && operation === "summary"
              ? Effect.fail(failure)
              : Effect.succeed(
                  makeSummary(input, {
                    state: "merged",
                    mergedAt: NOW,
                    title: input.projectId,
                  }),
                ),
          stack: (input) =>
            failing && input.projectId === PROJECT_ID && operation === "stack"
              ? Effect.fail(failure)
              : Effect.succeed({
                  id: input.projectId,
                  number: 42,
                  url: "https://github.com/owner/repository/stacks/42",
                  base: "main",
                  layers: [{ number: 42, headBranch: "feature", state: "merged" }],
                }),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);
          yield* reactor.requestSync(link);
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          const commands = yield* Ref.get(fixture.syncCommands);
          assert.sameDeepMembers(
            commands.map((command) => [
              command.threadId,
              command.snapshot.title,
              command.stack?.id,
            ]),
            [
              ["healthy", otherProject, otherProject],
              ["same-project", otherProject, otherProject],
            ],
          );
          assert.sameMembers(
            (yield* Ref.get(fixture.summaryCalls)).map((call) => call.projectId),
            [PROJECT_ID, otherProject],
          );
          assert.sameMembers(
            (yield* Ref.get(fixture.stackCalls)).map((call) => call.projectId),
            operation === "stack" ? [PROJECT_ID, otherProject] : [otherProject],
          );
          yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, commands));
          failing = false;
          yield* sweepAgain(fixture, reactor);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 3);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).at(-1)?.projectId, PROJECT_ID);
          const retried = (yield* Ref.get(fixture.syncCommands)).at(-1);
          assert.strictEqual(retried?.threadId, ThreadId.make("failing"));
          assert.strictEqual(retried?.snapshot.title, PROJECT_ID);
          assert.strictEqual(retried?.stack?.id, PROJECT_ID);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("recovers the HTTP port when syncing an older Forgejo link", () =>
    Effect.gen(function* () {
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("one", {
            pullRequests: [
              makeLink(42, null, {
                host: "forge.example",
                url: "http://forge.example:3000/owner/repository/pulls/42",
              }),
            ],
          }),
        ]),
        summary: (input) => Effect.succeed(makeSummary(input)),
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls))[0]?.host, "forge.example:3000");
        assert.strictEqual((yield* Ref.get(fixture.syncCommands))[0]?.host, "forge.example:3000");
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("takes the host's URL for a link whose URL left out the server's subpath", () =>
    Effect.gen(function* () {
      const htmlUrl = "https://forge.example/gitea/ORG/REPO/pulls/9";
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("one", {
            pullRequests: [
              makeLink(9, null, {
                host: "forge.example",
                repository: "org/repo",
                url: "https://forge.example/ORG/REPO/pulls/9",
                source: "agent",
              }),
            ],
          }),
        ]),
        summary: (input) =>
          Effect.succeed(
            makeSummary(input, {
              provider: SourceControlProviderKind.make("forgejo"),
              url: htmlUrl,
            }),
          ),
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        const [sync] = yield* Ref.get(fixture.syncCommands);
        assert.strictEqual(sync === undefined ? undefined : Reflect.get(sync, "url"), htmlUrl);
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

  it.effect.each([
    { provider: "github" as const, updatedAt: "2026-08-28T00:00:00.000Z" },
    { provider: "forgejo" as const, updatedAt: "2026-08-27T00:00:00.000Z" },
  ])("persists unknown mergeability for $provider at $updatedAt", ({ provider, updatedAt }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("one", {
            pullRequests: [makeLink(42, { mergeability: "mergeable" })],
          }),
        ]),
        summary: (input) =>
          Effect.succeed(
            makeSummary(input, {
              provider: SourceControlProviderKind.make(provider),
              updatedAt,
              mergeability: "unknown",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        const commands = yield* Ref.get(fixture.syncCommands);
        assert.deepStrictEqual(
          commands.map((command) => command.snapshot.mergeability),
          ["unknown"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("refreshes closed links through each project after reopening elsewhere", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const invalidated = yield* Ref.make<ReadonlyArray<ProjectId>>([]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("first", { pullRequests: [makeLink(42, { state: "closed" })] }),
          makeThread("second", {
            projectId: ProjectId.make("second-project"),
            pullRequests: [makeLink(42, { state: "closed" })],
          }),
        ]),
        invalidate: ({ reference }) =>
          reference !== undefined
            ? Ref.update(invalidated, (projects) => [...projects, reference.projectId])
            : Effect.void,
        summary: (input) =>
          Ref.get(invalidated).pipe(
            Effect.map((projects) =>
              makeSummary(input, {
                state: projects.includes(input.projectId) ? "open" : "closed",
              }),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        yield* reactor.requestSync({
          host: "github.com",
          repository: "owner/repository",
          number: 42,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.sameMembers(
          [...(yield* Ref.get(invalidated))],
          [PROJECT_ID, ProjectId.make("second-project")],
        );
        assert.sameMembers(
          (yield* Ref.get(fixture.stackCalls)).map((call) => call.projectId),
          [PROJECT_ID, ProjectId.make("second-project")],
        );
        const commands = yield* Ref.get(fixture.syncCommands);
        yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, commands));
        const snapshot = yield* Ref.get(fixture.snapshots);
        assert.deepStrictEqual(
          snapshot.threads.map((thread) => thread.pullRequests[0]?.snapshot?.state),
          ["open", "open"],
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

  it.effect("stops reading a pull request a day after it closed, until a refresh asks", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const closed = (closedAt: string | null) => ({ state: "closed" as const, closedAt });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("closed", {
            pullRequests: [
              makeLink(1, closed("2026-08-20T00:00:00.000Z")),
              makeLink(2, closed("2026-08-26T00:00:00.000Z")),
              makeLink(3, closed("2026-08-28T11:00:00.000Z")),
              makeLink(4, closed(null)),
            ],
          }),
        ]),
        summary: (input) => Effect.succeed(makeSummary(input, { state: "closed", closedAt: NOW })),
      });
      const reads = Ref.get(fixture.summaryCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.number).toSorted()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        // Closed within the day, or with no close time, keeps the fifteen-minute cadence.
        assert.deepStrictEqual(yield* reads, [3, 4]);
        for (let index = 0; index < 15; index += 1) yield* sweepAgain(fixture, reactor);
        assert.deepStrictEqual(yield* reads, [3, 3, 4, 4]);

        yield* reactor.requestSync({
          host: "github.com",
          repository: "owner/repository",
          number: 1,
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* reads, [1, 3, 3, 4, 4]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("re-reads a merged pull request until the host supplies its merge time", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged", { pullRequests: [makeLink(1, { state: "merged" })] }),
        ]),
        invalidate: ({ reference }) =>
          Ref.update(invalidated, (numbers) => [...numbers, reference?.number ?? -1]),
        summary: (input) =>
          Effect.succeed(
            makeSummary(input, { state: "merged", mergedAt: "2026-08-27T00:00:00.000Z" }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        const firstSweep = yield* Ref.get(fixture.syncCommands);
        assert.deepStrictEqual(yield* Ref.get(invalidated), [1]);
        assert.strictEqual(firstSweep.at(-1)?.snapshot.mergedAt, "2026-08-27T00:00:00.000Z");
        yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, firstSweep));

        for (let index = 0; index < 15; index += 1) yield* sweepAgain(fixture, reactor);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "reads a creation time once for a settled thread's saved snapshots that predate it",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const merged = (number: number, headBranch: string, baseBranch: string, mergedAt: string) =>
          makeLink(number, { state: "merged", headBranch, baseBranch, mergedAt });
        const reportsCreatedAt = yield* Ref.make(false);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("promoted", {
              settledAt: "2026-08-20T00:00:00.000Z",
              pullRequests: [
                merged(1, "feature-a", "staging", "2026-01-02T00:00:00.000Z"),
                merged(2, "feature-b", "staging", "2026-01-03T00:00:00.000Z"),
                merged(3, "staging", "main", "2026-01-05T00:00:00.000Z"),
              ],
            }),
          ]),
          summary: (input) =>
            Ref.get(reportsCreatedAt).pipe(
              Effect.map((reports) =>
                makeSummary(input, {
                  state: "merged",
                  headBranch: "staging",
                  mergedAt: "2026-01-05T00:00:00.000Z",
                  ...(reports ? { createdAt: "2026-01-04T00:00:00.000Z" } : {}),
                }),
              ),
            ),
        });
        const chains = Effect.map(Ref.get(fixture.snapshots), (snapshot) =>
          resolveThreadPullRequestChains(snapshot.threads[0]!.pullRequests).map((chain) =>
            chain.layers.map((layer) => layer.number),
          ),
        );

        yield* Effect.gen(function* () {
          assert.deepStrictEqual(yield* chains, [[3, 1, 2]]);
          // A host that does not report the time is asked once, not on every sweep.
          const reactor = yield* startAndSweep(fixture);
          for (let index = 0; index < 5; index += 1) yield* sweepAgain(fixture, reactor);
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number),
            [3],
          );
        }).pipe(Effect.provide(fixture.layer));

        // After a restart the host reports it: only the promotion PR is read, and the feature
        // PRs merged before it existed stop being its layers.
        yield* Ref.set(reportsCreatedAt, true);
        yield* Ref.set(fixture.summaryCalls, []);
        yield* Effect.gen(function* () {
          yield* startAndSweep(fixture);
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.summaryCalls)).map((call) => call.number),
            [3],
          );
          const synced = yield* Ref.get(fixture.syncCommands);
          yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, synced));
          assert.deepStrictEqual(yield* chains, [[1], [2], [3]]);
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

  it.effect.each([true, false])(
    "syncs linked draft status %s as soon as a reader reports a change",
    (isDraft) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const draft = yield* Ref.make(!isDraft);
        const invalidated = yield* Ref.make<ReadonlyArray<number>>([]);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("agent", { pullRequests: [makeLink(7, { isDraft: !isDraft })] }),
          ]),
          summary: (input) =>
            Ref.get(draft).pipe(Effect.map((isDraft) => makeSummary(input, { isDraft }))),
          invalidate: ({ reference }) =>
            Ref.update(invalidated, (numbers) => [...numbers, reference?.number ?? -1]),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          yield* Ref.set(draft, isDraft);
          yield* Queue.offer(fixture.stateChanges, {
            host: "github.com",
            repository: "owner/repository",
            number: 7,
          });
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;

          assert.deepStrictEqual(yield* Ref.get(invalidated), [7]);
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.syncCommands)).map((command) => command.snapshot.isDraft),
            [isDraft],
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

  it.effect("reads a burst of requested links in one sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        summary: (input) =>
          Effect.gen(function* () {
            if (input.number === 1) {
              yield* Deferred.succeed(reading, undefined);
              yield* Deferred.await(release);
            }
            return makeSummary(input);
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot(
            [1, 2, 3, 4].map((number) =>
              makeThread(`thread-${number}`, { pullRequests: [makeLink(number)] }),
            ),
          ),
        );
        const request = (number: number) =>
          reactor.requestSync({ host: "github.com", repository: "owner/repository", number });
        yield* request(1);
        yield* Deferred.await(reading);
        yield* Effect.forEach([2, 3, 4], request, { discard: true });
        yield* Deferred.succeed(release, undefined);
        yield* reactor.drain;
        assert.strictEqual(yield* Queue.size(fixture.snapshotReads), 2);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls)).map((ref) => ref.number).toSorted(),
          [1, 2, 3, 4],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads hosts that batch all at once and other hosts at the old sweep width", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const numbers = Array.from({ length: 60 }, (_, index) => index + 1);
      const hostOf = (number: number) => (number <= 30 ? "github.com" : "gitlab.example.com");
      const batches = (input: PullRequestRef) => input.host === "github.com";
      const batched = yield* Ref.make(0);
      const unbatched = yield* Ref.make(0);
      const started = yield* Queue.unbounded<void>();
      const release = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          numbers.map((number) =>
            makeThread(`thread-${number}`, {
              pullRequests: [makeLink(number, null, { host: hostOf(number) })],
            }),
          ),
        ),
        batchesReads: batches,
        summary: (input) => {
          const inFlight = batches(input) ? batched : unbatched;
          return Ref.update(inFlight, (count) => count + 1).pipe(
            Effect.andThen(Queue.offer(started, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Ref.update(inFlight, (count) => count - 1)),
            Effect.as(makeSummary(input)),
          );
        },
      });
      yield* Effect.gen(function* () {
        const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
        yield* reactor.start();
        yield* Deferred.succeed(fixture.activation, undefined);
        yield* Queue.takeN(started, 55);
        assert.strictEqual(yield* Ref.get(batched), 30);
        assert.strictEqual(yield* Ref.get(unbatched), 25);
        yield* Deferred.succeed(release, undefined);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, numbers.length);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("leaves every forge CLI slot for reads outside the sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const asked = yield* Queue.unbounded<void>();
      const started = yield* Queue.unbounded<string>();
      const release = yield* Deferred.make<void>();
      const vcs = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Queue.offer(started, input.args.at(-1)!).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
              ),
          }),
        ),
      );
      const glab = (number: string) =>
        vcs.run({
          operation: "synthetic.glab.view",
          command: "glab",
          args: ["mr", "view", number],
          cwd: "/workspace",
        });
      const numbers = Array.from({ length: 6 }, (_, index) => index + 1);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          numbers.map((number) =>
            makeThread(`thread-${number}`, {
              pullRequests: [makeLink(number, null, { host: "gitlab.example.com" })],
            }),
          ),
        ),
        batchesReads: () => false,
        summary: (input) =>
          Queue.offer(asked, undefined).pipe(
            Effect.andThen(glab(String(input.number))),
            Effect.orDie,
            Effect.as(makeSummary(input)),
          ),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
        yield* reactor.start();
        yield* Deferred.succeed(fixture.activation, undefined);
        yield* Queue.takeN(asked, numbers.length);
        yield* Queue.takeN(started, 3);
        const panels = yield* Effect.forEach(["panel-1", "panel-2", "panel-3", "panel-4"], (name) =>
          glab(name).pipe(Effect.forkChild({ startImmediately: true })),
        );
        assert.deepStrictEqual([...(yield* Queue.takeN(started, panels.length))].toSorted(), [
          "panel-1",
          "panel-2",
          "panel-3",
          "panel-4",
        ]);
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(panels, Fiber.join);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, numbers.length);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads a member a sibling flags while the sweep is full", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const stackOf = (layers: ReadonlyArray<number>) => ({
        id: "9",
        number: 9,
        url: "https://github.com/owner/repository/stack/9",
        base: "main",
        layers: layers.map(stackLayer),
      });
      // #50 is merged and not due until #1's stack read shows it a different layer list.
      const merged = makeLink(
        50,
        { state: "merged", mergedAt: NOW },
        { stack: { kind: "native", ...stackOf([50]) } },
      );
      const started = yield* Ref.make(0);
      const full = yield* Deferred.make<void>();
      const synced1 = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          // Another host takes 24 of the 25 shared slots and #1 the last one.
          ...Array.from({ length: 24 }, (_, index) =>
            makeThread(`thread-${index + 2}`, {
              pullRequests: [makeLink(index + 2, null, { host: "gitlab.example.com" })],
            }),
          ),
          makeThread("thread-1", { pullRequests: [makeLink(1)] }),
          makeThread("thread-50", { pullRequests: [merged] }),
        ]),
        batchesReads: () => false,
        // #1 reads once all 25 slots are taken; the other 24 hold theirs until #1 has synced.
        summary: (input) =>
          Ref.updateAndGet(started, (count) => count + 1).pipe(
            // Forked, so #1 resumes only after the sweep has handed out its next slot.
            Effect.tap((count) =>
              count === 25 ? Effect.forkChild(Deferred.succeed(full, undefined)) : Effect.void,
            ),
            Effect.andThen(
              input.number === 50
                ? Effect.void
                : Deferred.await(input.number === 1 ? full : synced1),
            ),
            Effect.as(makeSummary(input)),
          ),
        stack: (input) => Effect.succeed(input.number === 1 ? stackOf([1, 50]) : null),
        onSync: (command) =>
          command.number === 1 ? Deferred.succeed(synced1, undefined) : Effect.void,
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        const read = (yield* Ref.get(fixture.summaryCalls)).map((ref) => ref.number);
        assert.include(read, 50);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("skips the stack read for a pull request the summary places in no stack", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("unstacked", { pullRequests: [makeLink(1)] }),
          makeThread("stacked", { pullRequests: [makeLink(2)] }),
          makeThread("unknown", { pullRequests: [makeLink(3)] }),
        ]),
        summary: (input) =>
          Effect.succeed(
            makeSummary(
              input,
              input.number === 1
                ? { stack: null }
                : input.number === 2
                  ? { stack: { number: 9, position: 1, size: 2, base: "main" } }
                  : {},
            ),
          ),
      });
      yield* Effect.gen(function* () {
        yield* startAndSweep(fixture);
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.stackCalls)).map((ref) => ref.number).toSorted(),
          [2, 3],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.syncCommands)).map((command) => command.number).toSorted(),
          [1, 2, 3],
        );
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
        assert.deepStrictEqual(yield* Ref.get(fixture.summaryCalls), []);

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

  it.effect("re-reads every member's layers once a new layer joins the stack", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const stack = makeGrowingStack();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(18), makeLink(20)] })]),
        stack: stack.read,
      });
      const sweepAndApply = (reactor: PullRequestSyncReactor.PullRequestSyncReactor["Service"]) =>
        sweepAgain(fixture, reactor).pipe(Effect.andThen(applyRecordedSyncs(fixture)));

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* applyRecordedSyncs(fixture);
        assert.deepStrictEqual(yield* storedStackLayers(fixture), [
          [18, [18, 20]],
          [20, [18, 20]],
        ]);
        const readsBeforeGrowth = (yield* Ref.get(fixture.stackCalls)).length;

        // #83 is pushed on top and linked; only its own link starts without a snapshot.
        stack.grow();
        yield* linkPullRequest83(fixture);
        yield* sweepAndApply(reactor);
        yield* sweepAndApply(reactor);

        assert.deepStrictEqual(yield* storedStackLayers(fixture), [
          [18, [18, 20, 83]],
          [20, [18, 20, 83]],
          [83, [18, 20, 83]],
        ]);
        const readsAfterGrowth = (yield* Ref.get(fixture.stackCalls)).slice(readsBeforeGrowth);
        assert.deepStrictEqual(readsAfterGrowth.map((ref) => ref.number).toSorted(), [18, 20, 83]);

        // Every member agrees now, so a further sweep reads no stack.
        yield* sweepAndApply(reactor);
        assert.strictEqual(
          (yield* Ref.get(fixture.stackCalls)).length,
          readsBeforeGrowth + readsAfterGrowth.length,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads past the cache when a sibling flags a member during its summary read", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const stack = makeGrowingStack();
      const synced83 = yield* Deferred.make<void>();
      let holdSummary = false;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(18)] })]),
        invalidate: stack.invalidate,
        stack: stack.cachedRead,
        // #18's summary stays in flight until #83 has read its stack, flagged #18 and synced.
        summary: (input) =>
          (holdSummary && input.number === 18 ? Deferred.await(synced83) : Effect.void).pipe(
            Effect.as(makeSummary(input, { updatedAt: NOW })),
          ),
        onSync: (command) =>
          command.number === 83 ? Deferred.succeed(synced83, undefined) : Effect.void,
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* applyRecordedSyncs(fixture);

        // 30 s later a state change refreshes #18, which caches its two-layer read until 90 s.
        yield* TestClock.adjust("30 seconds");
        yield* requestAndApply(fixture, reactor, 18);

        // #83 is pushed on top and linked as the scheduled sweep at 60 s starts, so that sweep
        // reads #83 for the first time while #18's summary is still in flight.
        stack.grow();
        yield* linkPullRequest83(fixture);
        holdSummary = true;
        const invalidatedBefore = stack.invalidated.length;
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        yield* applyRecordedSyncs(fixture);

        assert.deepStrictEqual(yield* storedStackLayers(fixture), [
          [18, [18, 20, 83]],
          [83, [18, 20, 83]],
        ]);
        assert.deepStrictEqual(stack.invalidated.slice(invalidatedBefore), [18]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("leaves stacks in other repositories alone when their ids match", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      // Without a host id the GitHub decoder falls back to the stack number, so two
      // repositories can both report stack "3".
      const otherLink = makeLink(7, null, {
        repository: "owner/other",
        url: "https://github.com/owner/other/pull/7",
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("one", { pullRequests: [makeLink(1), otherLink] })]),
        stack: (input) =>
          Effect.succeed({
            id: "3",
            number: 3,
            url: `https://github.com/${input.repository}/stack/3`,
            base: "main",
            layers: [
              { number: input.number, headBranch: "layer-1", state: "open" },
              { number: input.number + 1, headBranch: "layer-2", state: "open" },
            ],
          }),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* applyRecordedSyncs(fixture);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 2);

        yield* sweepAgain(fixture, reactor);
        yield* sweepAgain(fixture, reactor);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 2);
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
    "retries missing links every fifteen minutes and resumes normal reads after recovery",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const found = yield* Ref.make(false);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("missing", { pullRequests: [makeLink(9), makeLink(10, {})] }),
          ]),
          summary: (input) =>
            Ref.get(found).pipe(
              Effect.flatMap((available) =>
                available ? Effect.succeed(makeSummary(input)) : missingSummary,
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
          for (let index = 0; index < 14; index += 1) yield* sweepAgain(fixture, reactor);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
          yield* sweepAgain(fixture, reactor);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 4);
          assert.deepStrictEqual(yield* Ref.get(fixture.syncCommands), []);

          yield* Ref.set(found, true);
          for (let index = 0; index < 14; index += 1) yield* sweepAgain(fixture, reactor);
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 4);
          yield* sweepAgain(fixture, reactor);
          const commands = yield* Ref.get(fixture.syncCommands);
          assert.deepStrictEqual(
            commands.map((command) => command.number),
            [9],
          );
          yield* Ref.update(fixture.snapshots, (snapshot) => applySync(snapshot, commands));
          // Recovered quiet open pull requests return to the five-minute cadence.
          for (let index = 0; index < 5; index += 1) yield* sweepAgain(fixture, reactor);
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.summaryCalls))
              .map((call) => call.number)
              .toSorted((left, right) => left - right),
            [9, 9, 9, 9, 10, 10, 10, 10],
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("stops reading a pull request on a host it cannot browse each sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("unsupported", { pullRequests: [makeLink(9, { state: "open" })] }),
          makeThread("fine", { pullRequests: [makeLink(8, { state: "open" })] }),
        ]),
        summary: (input) =>
          input.number === 9
            ? Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }))
            : Effect.succeed(makeSummary(input)),
      });
      const unsupportedReads = Ref.get(fixture.summaryCalls).pipe(
        Effect.map((calls) => calls.filter((call) => call.number === 9).length),
      );
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        for (let index = 0; index < 5; index += 1) yield* sweepAgain(fixture, reactor);
        const afterSweeps = yield* unsupportedReads;

        // A refresh another link asks for must not re-read the unsupported one as well.
        yield* reactor.requestSync(makeLink(9));
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        const afterItsRefresh = yield* unsupportedReads;
        for (let index = 0; index < 3; index += 1) {
          yield* reactor.requestSync(makeLink(8));
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(
          { afterSweeps, afterItsRefresh, afterOtherRefreshes: yield* unsupportedReads },
          { afterSweeps: 1, afterItsRefresh: 2, afterOtherRefreshes: 2 },
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "holds missing links through sibling and link updates but honors a reader refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([makeThread("missing", { pullRequests: [makeLink(9)] })]),
          summary: (input) =>
            input.number === 9 ? missingSummary : Effect.succeed(makeSummary(input)),
        });
        const missingReads = Ref.get(fixture.summaryCalls).pipe(
          Effect.map((calls) => calls.filter((call) => call.number === 9).length),
        );
        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          const linked = makeThread("missing", { pullRequests: [makeLink(9), makeLink(8)] });
          yield* Ref.set(fixture.snapshots, makeSnapshot([linked]));
          yield* Queue.offer(fixture.domainEvents, {
            type: "thread.pull-request-synced",
            id: EventId.make("sibling-synced"),
            threadId: linked.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: { ...v2PullRequestThread(linked), lastVisitedAt: null },
          });
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          const afterSiblingSync = yield* missingReads;
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.syncCommands)).map((command) => command.number),
            [8],
          );

          yield* Queue.offer(fixture.domainEvents, {
            type: "thread.pull-request-link-updated",
            id: EventId.make("missing-link-updated"),
            threadId: linked.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: makeLink(9),
          });
          // Let the event consumer finish even when it correctly queues no sweep.
          yield* TestClock.adjust(0);
          yield* reactor.drain;
          const afterLinkUpdate = yield* missingReads;

          yield* Queue.offer(fixture.stateChanges, makeLink(9));
          yield* TestClock.adjust(0);
          yield* reactor.drain;
          const afterReaderRefresh = yield* missingReads;
          yield* sweepAgain(fixture, reactor);
          assert.deepStrictEqual(
            {
              afterSiblingSync,
              afterLinkUpdate,
              afterReaderRefresh,
              afterSweep: yield* missingReads,
            },
            { afterSiblingSync: 1, afterLinkUpdate: 1, afterReaderRefresh: 2, afterSweep: 2 },
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("a pending stack retry respects the missing summary backoff", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const found = yield* Ref.make(true);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("missing", { pullRequests: [makeLink(4)] })]),
        summary: (input) =>
          Ref.get(found).pipe(
            Effect.flatMap((available) =>
              available ? Effect.succeed(makeSummary(input)) : missingSummary,
            ),
          ),
        stack: () =>
          Effect.fail(new PullRequestOperationError({ operation: "stack", detail: "host down" })),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
        yield* Ref.set(found, false);
        yield* sweepAgain(fixture, reactor);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        for (let index = 0; index < 14; index += 1) yield* sweepAgain(fixture, reactor);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        yield* sweepAgain(fixture, reactor);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 3);
        assert.strictEqual((yield* Ref.get(fixture.stackCalls)).length, 1);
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

  it.effect.each([
    "gh pr merge 7 --squash 2>&1 | tail -3",
    "cafe pr merge 7 --squash",
    "az repos pr update --id 7 --status completed",
  ])("reads open links fresh only for a thread that ran `%s`", (mergeCommand) =>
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
          commandRan(agent, "cd app && git -C . push --force-with-lease", undefined, "push"),
          commandRan(agent, '/bin/zsh -lc "gh stack submit --auto"', undefined, "stack"),
        ]);
        for (const item of ["push", "stack"]) {
          const command = yield* Queue.take(fixture.reopenCommands);
          assert.deepStrictEqual(
            [command.threadId, command.commandId],
            [agent, `server:pr-push-checks:agent:item:agent:${item}`],
          );
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reads open links again when the run ends, after `merge --auto` left them open", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const state = yield* Ref.make<PullRequestSummary["state"]>("open");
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
      });

      yield* Effect.gen(function* () {
        const reactor = yield* startAndSweep(fixture);
        yield* Queue.offer(
          fixture.domainEvents,
          commandRan(ThreadId.make("agent"), "gh pr merge 7 --auto"),
        );
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        yield* Ref.set(state, "merged");
        yield* Ref.set(fixture.syncCommands, []);

        yield* Queue.offer(fixture.domainEvents, runUpdated(ThreadId.make("agent"), "completed"));
        yield* Queue.take(fixture.snapshotReads);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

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

  it.effect.each(["open", "closed"] as const)(
    "reads %s links fresh as soon as a merge command ends, before its run ends",
    (initialState) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<PullRequestSummary["state"]>(initialState);
        const initialSnapshot = {
          state: initialState,
          closedAt: initialState === "closed" ? "2026-08-20T00:00:00.000Z" : null,
        };
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("agent", { pullRequests: [makeLink(7, initialSnapshot)] }),
          ]),
          summary: (input) =>
            Ref.get(state).pipe(
              Effect.map((current) =>
                makeSummary(
                  input,
                  current === "merged" ? { state: current, mergedAt: NOW } : initialSnapshot,
                ),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* startAndSweep(fixture);
          yield* Ref.set(state, "merged");
          yield* Ref.set(fixture.summaryCalls, []);

          yield* Queue.offer(
            fixture.domainEvents,
            commandRan(ThreadId.make("agent"), "gh pr merge 7"),
          );
          yield* Queue.take(fixture.snapshotReads);
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;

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
      name: "a Codex script quoted in pieces around a heredoc",
      input:
        "/bin/zsh -lc \"cat > /tmp/body.md <<'EOF'\nSet the \"'`hidden`'\" flag.\nEOF\ngh pr create --fill --body-file /tmp/body.md\"",
      output: "https://github.com/owner/repository/pull/62\n",
      linked: [62],
    },
    {
      name: "an older pull request read in the same command",
      input: "gh pr view 120 --json url --jq .url && gh pr create --fill",
      output:
        "https://github.com/owner/repository/pull/120\nhttps://github.com/owner/repository/pull/124",
      linked: [124],
    },
    {
      name: "both layers of a stack",
      input: "gh pr create --base main --head a --fill && gh pr create --base a --head b --fill",
      output:
        "https://github.com/owner/repository/pull/124\nhttps://github.com/owner/repository/pull/125",
      linked: [124, 125],
    },
    {
      name: "the first pull request of a new repository",
      input: "cargo test 2>&1 | tail -1 && timeout 60 gh pr create -R owner/repository --fill",
      output: "test result: ok\nhttps://github.com/owner/repository/pull/1",
      linked: [1],
    },
    {
      name: "a GitLab merge request",
      input: "glab mr create --fill --yes",
      output:
        "!3 Fix the thing (feature)\n https://gitlab.com/owner/repository/-/merge_requests/3\n",
      linked: [3],
    },
    {
      name: "a new pull request whose number appears in the create command",
      input: "timeout 60 gh pr create --fill",
      output: "https://github.com/owner/repository/pull/60",
      linked: [60],
    },
    {
      name: "a create subcommand that does not end its shell word",
      input: "gh pr create#typo; gh pr view --json url --jq .url",
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create after an empty heredoc",
      input: "cat > /tmp/notes.md <<'EOF'\nEOF\ngh pr create --fill",
      output: "https://github.com/owner/repository/pull/124",
      linked: [124],
    },
    {
      name: "a create after quoted heredoc text",
      input: "echo '<<EOF'; gh pr create --fill\ntrue",
      output: "<<EOF\nhttps://github.com/owner/repository/pull/31",
      linked: [31],
    },
    {
      name: "a create after a comment mentioning a heredoc",
      input: "# <<EOF\ngh pr create --fill\ntrue",
      output: "https://github.com/owner/repository/pull/32",
      linked: [32],
    },
    {
      name: "a create whose quoted heredoc body has a lone quote and mentions a listing command",
      input:
        'gh pr create --title "x" --body "$(cat <<\'EOF\'\nA 5" margin; see gh pr status\nuses gh api\nEOF\n)"',
      output: "https://github.com/owner/repository/pull/42",
      linked: [42],
    },
    {
      name: "a create whose multiline quoted heredoc body has a lone quote and mentions a listing command",
      input:
        'gh pr create --title "x" --body "$(\ncat <<\'EOF\'\nA 5" margin; see gh pr status\nuses gh api\nEOF\n)"',
      output: "https://github.com/owner/repository/pull/42",
      linked: [42],
    },
    {
      name: "a create whose body quote never closes around repeated heredoc substitutions",
      input: `gh pr create --body "${"$(<<A\nA\n".repeat(200)}`,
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
      name: "a create command quoted in another program's query",
      input: `sqlite3 audit.db "select output from items where input like '%gh pr create%'"`,
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create command with a separator inside quotes",
      input: "echo 'example: gh pr create; gh pr create --fill' && gh pr view --json url --jq .url",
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
      name: "a create command only in heredoc text",
      input:
        "cat > notes.md <<'EOF'\nOpen it with gh pr create.\nEOF\ngh pr list --json url --jq '.[].url'",
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create command in heredoc text beside escaped quotes",
      input: "echo \\' <<EOF \\'\ngh pr create --fill\nEOF\ngh pr view --json url --jq .url",
      output: "' '\nhttps://github.com/owner/repository/pull/31",
      linked: [],
    },
    {
      name: "a create command in heredoc text after an ANSI-C quote",
      input:
        "printf '%s\\n' $'it\\'s'; cat <<EOF\n'\ngh pr create --fill\nEOF\ngh pr view --json url --jq .url",
      output: "it's\nhttps://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create command in heredoc text after an escaped space before #",
      input: "echo \\ # <<EOF\ngh pr create --fill\nEOF\ngh pr view --json url --jq .url",
      output: " #\nhttps://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create beside a named read after a comment with an apostrophe",
      input:
        "# don't treat <<EOF as code\ngh pr create --fill >/dev/null\ngh pr view 31 --json url --jq .url",
      output: "https://github.com/owner/repository/pull/31",
      linked: [],
    },
    {
      name: "a create beside a named read after heredoc text with an apostrophe",
      input:
        "echo '<<FAKE'; cat <<EOF\n'\nEOF\ngh pr create --fill >/dev/null\ngh pr view 31 --json url --jq .url",
      output: "<<FAKE\n'\nhttps://github.com/owner/repository/pull/31",
      linked: [],
    },
    {
      name: "a create command after a comment that starts at a separator",
      input: "gh pr view --json url --jq .url;# note; gh pr create --fill",
      output: "https://github.com/owner/repository/pull/124",
      linked: [],
    },
    {
      name: "a create beside a command that lists other pull requests",
      input: "gh pr list --json url --jq '.[].url' && gh pr create --fill > /dev/null",
      output: "https://github.com/owner/repository/pull/120",
      linked: [],
    },
    {
      name: "another host's URL beside a create command",
      input: "gh pr create --fill",
      output: "https://gitlab.com/owner/repository/-/merge_requests/3",
      linked: [],
    },
    {
      name: "an existing pull request quoted in another command",
      input:
        "printf '%s\\n' 'https://github.com/owner/repository/pull/120'; gh pr create --fill > /dev/null",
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
