import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const layerNoTrackedFolders = Layer.merge(
  NodeServices.layer,
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
  }),
);

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:capture-failure"),
        threadId: ThreadId.make("thread:capture-failure"),
        runId: RunId.make("run:capture-failure:1"),
        nodeId: NodeId.make("node:capture-failure:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:capture-failure"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/ignored",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      for (const captureError of [
        new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: scope.cwd,
          timeoutMs: 30000,
        }),
        new VcsUnsupportedOperationError({
          operation: "test.capture",
          kind: "git",
          detail: "The workspace directory is ignored by its Git repository.",
        }),
      ]) {
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerNoTrackedFolders,
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const baseline = yield* Effect.result(
            checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
          );
          const checkpoint = yield* checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          });

          assert.deepEqual(
            { baseline: baseline._tag, turn: checkpoint.status, files: checkpoint.files },
            captureError._tag === "VcsUnsupportedOperationError"
              ? { baseline: "Success", turn: "missing", files: [] }
              : { baseline: "Failure", turn: "error", files: [] },
          );
          if (baseline._tag === "Failure") {
            assert.strictEqual(baseline.failure.cause, captureError);
          } else {
            const materialized = yield* checkpoints.materializeBaselineCheckpoint({
              scope,
              ordinalWithinScope: 0,
              nodeId: scope.nodeId,
              capturedAt: scope.createdAt,
            });
            assert.strictEqual(materialized.status, "missing");
          }
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

it.effect(
  "bounds a slow baseline snapshot but waits for an in-flight capture of the same ref",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:slow-baseline"),
        threadId: ThreadId.make("thread:slow-baseline"),
        runId: RunId.make("run:slow-baseline:1"),
        nodeId: NodeId.make("node:slow-baseline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:slow-baseline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/slow",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const snapshots = yield* Ref.make(0);
      const firstSnapshotStarted = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureCheckpoint: ({ checkpointRef }) =>
                Effect.gen(function* () {
                  yield* Ref.update(snapshots, (count) => count + 1);
                  yield* Deferred.succeed(firstSnapshotStarted, undefined);
                  yield* Effect.sleep("10 seconds");
                  yield* Ref.update(refs, (current) => new Set([...current, checkpointRef]));
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        // A stopped run's post-turn capture writes the next run's baseline ref while holding the lock.
        const postTurn = yield* checkpoints
          .capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstSnapshotStarted);
        const waitingBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 1 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual((yield* Fiber.join(postTurn)).status, "ready");
        assert.strictEqual((yield* Fiber.join(waitingBaseline))._tag, "Success");

        for (const ordinalWithinScope of [2, 3]) {
          const slowBaseline = yield* checkpoints
            .captureBaseline({ scope, ordinalWithinScope })
            .pipe(Effect.result, Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          const result = yield* Fiber.join(slowBaseline);
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.isTrue(Cause.isTimeoutError(result.failure.cause));
          }
        }
        const backedOffBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 4 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual((yield* Fiber.join(backedOffBaseline))._tag, "Success");
        assert.strictEqual(yield* Ref.get(snapshots), 3);
        assert.strictEqual((yield* Ref.get(refs)).size, 1);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect.each([
  { label: "a reused checkpoint", source: 2, copy: true, calls: ["copy"] },
  { label: "a declined copy", source: 2, copy: false, calls: ["copy", "snapshot"] },
])("baselines a turn after steered queued messages with $label", (row) =>
  Effect.gen(function* () {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:queue-gap"),
      threadId: ThreadId.make("thread:queue-gap"),
      runId: RunId.make("run:queue-gap:1"),
      nodeId: NodeId.make("node:queue-gap:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:queue-gap"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo/queue-gap",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () =>
              record("copy").pipe(
                Effect.andThen(row.copy === undefined ? Effect.never : Effect.succeed(row.copy)),
              ),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4, sourceOrdinalWithinScope: row.source })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "asks Git about a tracked repository once a turn and snapshots it only when changed",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:repositories"),
        threadId: ThreadId.make("thread:repositories"),
        runId: RunId.make("run:repositories:1"),
        nodeId: NodeId.make("node:repositories:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:repositories"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/wrapper",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const thread = { projectId: ProjectId.make("project:repositories"), worktreePath: null };
      const repositories = Array.from({ length: 30 }, (_, index) => `/wrapper/repo-${index}`);
      const [slowRepository, changedRepository] = [repositories[7]!, repositories[3]!];
      const unreadableRepository = repositories[5]!;
      const startHead = "a".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const slow = yield* Ref.make(true);
      const slowStarted = yield* Deferred.make<void>();
      const othersSeen = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    ...repositories.map((path) => ({
                      name: path,
                      path,
                      isGitRepository: true,
                      // The first is a task folder's worktree of a tracked checkout elsewhere.
                      ...(path === repositories[0] ? { repositoryPath: "/tracked/repo-0" } : {}),
                    })),
                    { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  // One repository is too slow for the turn to wait on.
                  if (cwd === slowRepository && (yield* Ref.get(slow))) {
                    yield* Deferred.succeed(slowStarted, undefined);
                    yield* Effect.sleep("1 minute");
                  }
                  yield* record(`status ${cwd}`);
                  if ((yield* Ref.get(calls)).length === repositories.length - 1) {
                    yield* Deferred.succeed(othersSeen, undefined);
                  }
                  return (yield* Ref.get(heads)).get(cwd) ?? startHead;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
                record(`snapshot ${cwd} at ${head[0]}`).pipe(
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              diffCheckpoints: ({ cwd }) =>
                cwd === unreadableRepository
                  ? Effect.fail(
                      new VcsProcessExitError({
                        operation: "test.diff",
                        command: "git",
                        cwd,
                        exitCode: 128,
                        detail: "fatal: unable to read tree",
                      }),
                    )
                  : Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        // The plain folder gets no scope.
        assert.deepEqual(
          scopes.map((repository) => repository.cwd),
          repositories,
        );
        // A scope works in the thread's checkout and is known by the tracked folder it stands for.
        assert.deepEqual(
          scopes.slice(0, 2).map((repository) => repository.repositoryPath),
          ["/tracked/repo-0", repositories[1]],
        );
        const captureAll = (ordinalWithinScope: number) =>
          Effect.forEach(scopes, (repository) =>
            checkpoints.captureRepository({
              scope: repository,
              runId: scope.runId!,
              nodeId: scope.nodeId,
              ordinalWithinScope,
              capturedAt: scope.createdAt,
              baselineCapturedAt: scope.createdAt,
              baselineRecorded: false,
            }),
          );

        // Every baseline shares the turn's budget; the slow repository is left without one.
        const firstTurn = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        yield* Deferred.await(othersSeen);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(firstTurn);
        yield* Ref.set(slow, false);

        // A turn that changes nothing writes nothing and records nothing.
        assert.isTrue((yield* captureAll(1)).every(Option.isNone));
        assert.isFalse((yield* Ref.get(calls)).some((call) => call.startsWith("snapshot")));

        // The next turn starts from what each repository's last run ended with, so only the
        // thread's own folder is read.
        yield* Ref.set(calls, []);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1, thread });
        assert.deepEqual(yield* Ref.get(calls), ["probe /wrapper"]);

        // The turn commits in two repositories: each baseline is snapshotted from where it started.
        // One of them cannot list what changed, which is not the same as nothing having changed.
        yield* Ref.set(
          heads,
          new Map([
            [changedRepository, "b".repeat(40)],
            [unreadableRepository, "b".repeat(40)],
          ]),
        );
        yield* Ref.set(calls, []);
        const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
        assert.deepEqual(
          recorded.map(({ baseline, checkpoint }) => ({
            cwd: scopes.find((repository) => repository.id === checkpoint.scopeId)?.cwd,
            baseline: baseline?.ordinalWithinScope,
            ordinal: checkpoint.ordinalWithinScope,
            files: checkpoint.files.map((file) => file.path),
          })),
          [
            { cwd: changedRepository, baseline: 1, ordinal: 2, files: ["file.ts"] },
            { cwd: unreadableRepository, baseline: 1, ordinal: 2, files: [] },
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
          [changedRepository, unreadableRepository].flatMap((cwd) => [
            `snapshot ${cwd} at a`,
            `snapshot ${cwd} at b`,
          ]),
        );
        assert.lengthOf(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("status")),
          repositories.length,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// A project can hold dozens of repositories with work in progress that a turn never touches.
it.effect("copies the baseline of a repository whose uncommitted work a turn left alone", () =>
  Effect.gen(function* () {
    const repository: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:untouched"),
      threadId: ThreadId.make("thread:untouched"),
      runId: RunId.make("run:untouched:1"),
      nodeId: NodeId.make("node:untouched:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:untouched"),
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
      cwd: "/wrapper/untouched",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const untouched = yield* Ref.make(true);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Effect.succeed(null),
            hasCheckpointRef: () => Effect.succeed(true),
            copyCheckpointRefIfUnchanged: ({ fromCheckpointRef, toCheckpointRef, excludePaths }) =>
              record(
                `copy ${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)} without ${excludePaths?.join()}`,
              ).pipe(Effect.andThen(Ref.get(untouched))),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captureTurn = (ordinalWithinScope: number) =>
        checkpoints.captureRepository({
          scope: repository,
          runId: repository.runId!,
          nodeId: repository.nodeId!,
          ordinalWithinScope,
          capturedAt: repository.createdAt,
          baselineCapturedAt: repository.createdAt,
          baselineRecorded: true,
          excludePaths: ["nested"],
        });

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      assert.deepEqual(yield* Ref.get(calls), ["copy /0 to /1 without nested"]);

      // Once a turn changes it, the repository is snapshotted as before.
      yield* Ref.set(untouched, false);
      yield* captureTurn(2);
      assert.deepEqual((yield* Ref.get(calls)).slice(1), [
        "copy /1 to /2 without nested",
        "snapshot",
      ]);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "backs off after repeated capture timeouts, then warms the capture index off the turn",
  () =>
    Effect.gen(function* () {
      const rootScope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:backoff-root"),
        threadId: ThreadId.make("thread:backoff"),
        runId: RunId.make("run:backoff:1"),
        nodeId: NodeId.make("node:backoff:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:backoff"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/slow-root",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const nestedRepoCwd = "/repo/slow-root/nested";
      const thread = { projectId: ProjectId.make("project:backoff"), worktreePath: null };
      const rootCaptures = yield* Ref.make(0);
      const nestedCaptures = yield* Ref.make(0);
      const nestedHead = yield* Ref.make<string | null>(null);
      const nestedFast = yield* Ref.make(false);
      const refs = yield* Ref.make(new Set<string>());
      const warmed = yield* Ref.make(false);
      const warmupStarted = yield* Deferred.make<void>();
      const releaseWarmup = yield* Deferred.make<void>();
      const warmupRefDeleted = yield* Deferred.make<void>();
      const timeoutError = (cwd: string) =>
        new VcsProcessTimeoutError({
          operation: "GitVcsDriver.checkpoints.captureCheckpoint",
          command: "git",
          cwd,
          timeoutMs: 30_000,
        });
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.succeed({
                  folders: [{ name: "nested", path: nestedRepoCwd, isGitRepository: true }],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: () => Effect.succeed(true),
              resolveCleanHead: (cwd) =>
                cwd === nestedRepoCwd ? Ref.get(nestedHead) : Effect.succeed(null),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((written) => written.has(checkpointRef))),
              captureHeadCheckpoint: ({ checkpointRef }) =>
                Ref.update(refs, (written) => new Set(written).add(checkpointRef)),
              copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
              diffCheckpoints: () => Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
              deleteCheckpointRefs: () => Deferred.succeed(warmupRefDeleted, undefined),
              // Staging this workspace outlasts the default Git timeout until its index is warm.
              captureCheckpoint: ({ cwd, stagingTimeoutMs }) =>
                Effect.gen(function* () {
                  yield* Ref.update(
                    cwd === nestedRepoCwd ? nestedCaptures : rootCaptures,
                    (count) => count + 1,
                  );
                  if (cwd === nestedRepoCwd && (yield* Ref.get(nestedFast))) {
                    return {
                      from: "a".repeat(40),
                      to: "b".repeat(40),
                      fromCapturedAt: "1700000000",
                      startHead: "a".repeat(40),
                      endHead: "a".repeat(40),
                      unchanged: false,
                    };
                  }
                  if ((stagingTimeoutMs ?? 0) > 30_000) {
                    yield* Deferred.succeed(warmupStarted, undefined);
                    yield* Deferred.await(releaseWarmup);
                    yield* Ref.set(warmed, true);
                    return null;
                  }
                  if (cwd !== nestedRepoCwd && (yield* Ref.get(warmed))) return null;
                  return yield* timeoutError(cwd);
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const captureTurn = (ordinalWithinScope: number) =>
          checkpoints.capture({
            scope: rootScope,
            runId: rootScope.runId!,
            nodeId: rootScope.nodeId,
            ordinalWithinScope,
            appRunOrdinal: ordinalWithinScope,
            capturedAt: rootScope.createdAt,
          });

        // Two consecutive full capture timeouts enter post-turn cooldown.
        assert.strictEqual((yield* captureTurn(1)).status, "error");
        assert.strictEqual((yield* captureTurn(2)).status, "error");
        assert.strictEqual(yield* Ref.get(rootCaptures), 2);

        // During cooldown, post-turn captures skip immediately without invoking Git.
        assert.strictEqual((yield* captureTurn(3)).status, "error");
        assert.strictEqual((yield* captureTurn(4)).status, "error");
        assert.strictEqual(yield* Ref.get(rootCaptures), 2);

        // Once the cooldown elapses, the long staging runs in the background: the turn does not
        // wait on it, and captures skip while it runs.
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* captureTurn(5)).status, "error");
        yield* Deferred.await(warmupStarted);
        assert.strictEqual((yield* captureTurn(6)).status, "error");
        assert.strictEqual(yield* Ref.get(rootCaptures), 3);
        yield* Deferred.succeed(releaseWarmup, undefined);
        yield* Deferred.await(warmupRefDeleted);

        // The next turn's baseline still skips, so its short budget cannot discard the warmed index.
        yield* checkpoints.captureBaseline({ scope: rootScope, ordinalWithinScope: 6 });
        assert.strictEqual(yield* Ref.get(rootCaptures), 3);

        // The warmed index lets the next capture finish within the default budget.
        assert.strictEqual((yield* captureTurn(7)).status, "ready");
        assert.strictEqual(yield* Ref.get(rootCaptures), 4);

        // Tracked nested repository baselines also record timeouts and skip once backed off.
        yield* Effect.result(
          checkpoints.captureBaseline({ scope: rootScope, ordinalWithinScope: 10, thread }),
        );
        yield* Effect.result(
          checkpoints.captureBaseline({ scope: rootScope, ordinalWithinScope: 11, thread }),
        );
        assert.strictEqual(yield* Ref.get(nestedCaptures), 2);

        yield* Effect.result(
          checkpoints.captureBaseline({ scope: rootScope, ordinalWithinScope: 12, thread }),
        );
        assert.strictEqual(yield* Ref.get(nestedCaptures), 2);

        // Backoff only skips staging: once the repository is committed clean, another thread
        // still records the commit its turn starts from AND clears the timeout backoff so a small
        // edit later in that turn captures without waiting for cooldown.
        const otherRoot: OrchestrationV2CheckpointScope = {
          ...rootScope,
          id: CheckpointScopeId.make("checkpoint-scope:backoff-other"),
          threadId: ThreadId.make("thread:backoff-other"),
        };
        const [otherNested] = yield* checkpoints.repositoryScopes({
          rootScope: otherRoot,
          ...thread,
        });
        // Two post-turn timeouts put the nested repo into post-turn cooldown.
        const timedOutTurn = (ordinalWithinScope: number) =>
          checkpoints.captureRepository({
            scope: otherNested!,
            runId: otherRoot.runId!,
            nodeId: otherRoot.nodeId,
            ordinalWithinScope,
            capturedAt: otherRoot.createdAt,
            baselineCapturedAt: otherRoot.createdAt,
            baselineRecorded: true,
          });
        assert.strictEqual(Option.getOrThrow(yield* timedOutTurn(1)).checkpoint.status, "error");
        assert.strictEqual(Option.getOrThrow(yield* timedOutTurn(2)).checkpoint.status, "error");

        // Now the repo is committed clean: baseline observes clean HEAD and clears backoff.
        yield* Ref.set(nestedHead, "a".repeat(40));
        yield* Effect.result(
          checkpoints.captureBaseline({ scope: otherRoot, ordinalWithinScope: 3, thread }),
        );
        // A small edit makes the repo dirty again; post-turn capture runs immediately (no cooldown)
        // and succeeds even with the default staging timeout.
        yield* Ref.set(nestedFast, true);
        yield* Ref.set(nestedHead, null);
        const recovered = yield* checkpoints.captureRepository({
          scope: otherNested!,
          runId: otherRoot.runId!,
          nodeId: otherRoot.nodeId,
          ordinalWithinScope: 4,
          capturedAt: otherRoot.createdAt,
          baselineCapturedAt: otherRoot.createdAt,
          baselineRecorded: false,
        });
        assert.strictEqual(Option.getOrThrow(recovered).baseline?.status, "ready");
        assert.strictEqual(Option.getOrThrow(recovered).checkpoint.status, "ready");
        assert.strictEqual(yield* Ref.get(nestedCaptures), 5);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect(
  "records enclosing nested-baseline deadlines only for captures actively staging, under the workspace lock",
  () =>
    Effect.gen(function* () {
      const rootScope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:nested-deadline"),
        threadId: ThreadId.make("thread:nested-deadline"),
        runId: RunId.make("run:nested-deadline:1"),
        nodeId: NodeId.make("node:nested-deadline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:nested-deadline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/wrapper-deadline",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const slowStagingCwd = "/wrapper-deadline/slow-staging";
      const permitWaitCwd = "/wrapper-deadline/permit-wait";
      const thread = { projectId: ProjectId.make("project:nested-deadline"), worktreePath: null };
      const stagingCount = yield* Ref.make(0);
      const permitWaitCount = yield* Ref.make(0);
      const permitWaitFast = yield* Ref.make(false);
      const allowStagingSuccess = yield* Ref.make(false);
      let holdPermitFinalizer: Deferred.Deferred<void> | null = null;
      let permitFinalizing: Deferred.Deferred<void> | null = null;
      let prepStarted = yield* Deferred.make<void>();
      let stagingStarted = yield* Deferred.make<void>();
      let permitWaitEntered = yield* Deferred.make<void>();

      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    { name: "slow-staging", path: slowStagingCwd, isGitRepository: true },
                    { name: "permit-wait", path: permitWaitCwd, isGitRepository: true },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: (cwd) => Effect.succeed(cwd !== rootScope.cwd),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  if (cwd === slowStagingCwd) {
                    // Nonzero preparation so the enclosing 5s budget expires before the inner 5s timer.
                    yield* Deferred.succeed(prepStarted, undefined);
                    yield* Effect.sleep("1 second");
                    return null;
                  }
                  return null;
                }),
              hasCheckpointRef: () => Effect.succeed(false),
              captureCheckpoint: ({ cwd, onStagingStart }) =>
                Effect.gen(function* () {
                  if (cwd === slowStagingCwd) {
                    yield* Ref.update(stagingCount, (count) => count + 1);
                    onStagingStart?.();
                    if (yield* Ref.get(allowStagingSuccess)) return null;
                    yield* Deferred.succeed(stagingStarted, undefined);
                    return yield* Effect.never;
                  }
                  yield* Ref.update(permitWaitCount, (count) => count + 1);
                  if (yield* Ref.get(permitWaitFast)) {
                    onStagingStart?.();
                    return null;
                  }
                  // Simulates waiting for a VCS permit or pre-staging discovery (onStagingStart never fires).
                  yield* Deferred.succeed(permitWaitEntered, undefined);
                  return yield* Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      holdPermitFinalizer === null || permitFinalizing === null
                        ? Effect.void
                        : Deferred.succeed(permitFinalizing, undefined).pipe(
                            Effect.andThen(Deferred.await(holdPermitFinalizer)),
                          ),
                    ),
                  );
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;

        // External interruption while staging must not count as a budget timeout.
        const cancelled = yield* checkpoints
          .captureBaseline({ scope: rootScope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(prepStarted);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(stagingStarted);
        yield* Fiber.interrupt(cancelled);
        assert.strictEqual(yield* Ref.get(stagingCount), 1);

        // Two enclosing 5s deadlines interrupt slow-staging after 1s of status prep.
        // permit-wait is interrupted BEFORE onStagingStart fires, so it must not be charged.
        for (const ordinalWithinScope of [1, 2]) {
          prepStarted = yield* Deferred.make<void>();
          stagingStarted = yield* Deferred.make<void>();
          permitWaitEntered = yield* Deferred.make<void>();
          const baseline = yield* checkpoints
            .captureBaseline({ scope: rootScope, ordinalWithinScope, thread })
            .pipe(Effect.forkChild);
          yield* Deferred.await(prepStarted);
          yield* Deferred.await(permitWaitEntered);
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(stagingStarted);
          yield* TestClock.adjust("4 seconds");
          yield* Fiber.join(baseline);
        }
        assert.strictEqual(yield* Ref.get(stagingCount), 3);
        assert.strictEqual(yield* Ref.get(permitWaitCount), 3);

        // Turn 3: slow-staging is now backed off (skipped), while permit-wait was never
        // penalized and still snapshots once unblocked.
        prepStarted = yield* Deferred.make<void>();
        yield* Ref.set(permitWaitFast, true);
        const third = yield* checkpoints
          .captureBaseline({ scope: rootScope, ordinalWithinScope: 3, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(prepStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(third);
        assert.strictEqual(yield* Ref.get(stagingCount), 3);
        assert.strictEqual(yield* Ref.get(permitWaitCount), 4);

        // Lock-ordering race: recover slow-staging, then interrupt a baseline while permit-wait
        // delays batch finalization; a queued capture on slow-staging succeeds immediately after
        // slow-staging releases its lock and must NOT have its cleared streak clobbered later.
        yield* Ref.set(allowStagingSuccess, true);
        const [slowScope] = yield* checkpoints.repositoryScopes({ rootScope, ...thread });
        assert.strictEqual(
          (yield* checkpoints.capture({
            scope: slowScope!,
            runId: rootScope.runId!,
            nodeId: rootScope.nodeId,
            ordinalWithinScope: 4,
            appRunOrdinal: 4,
            capturedAt: rootScope.createdAt,
          })).status,
          "ready",
        );

        yield* Ref.set(allowStagingSuccess, false);
        yield* Ref.set(permitWaitFast, false);
        prepStarted = yield* Deferred.make<void>();
        stagingStarted = yield* Deferred.make<void>();
        permitWaitEntered = yield* Deferred.make<void>();
        holdPermitFinalizer = yield* Deferred.make<void>();
        permitFinalizing = yield* Deferred.make<void>();

        const racingBaseline = yield* checkpoints
          .captureBaseline({ scope: rootScope, ordinalWithinScope: 5, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(prepStarted);
        yield* Deferred.await(permitWaitEntered);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(stagingStarted);

        // Queue a capture on slow-staging that will succeed as soon as the interrupted baseline
        // releases slow-staging's lock (while permit-wait is still finalizing).
        yield* Ref.set(allowStagingSuccess, true);
        const queuedCapture = yield* checkpoints
          .capture({
            scope: slowScope!,
            runId: rootScope.runId!,
            nodeId: rootScope.nodeId,
            ordinalWithinScope: 6,
            appRunOrdinal: 6,
            capturedAt: rootScope.createdAt,
          })
          .pipe(Effect.forkChild);

        yield* TestClock.adjust("4 seconds");
        yield* Deferred.await(permitFinalizing);
        assert.strictEqual((yield* Fiber.join(queuedCapture)).status, "ready");
        yield* Deferred.succeed(holdPermitFinalizer, undefined);
        yield* Fiber.join(racingBaseline);

        // If the interrupted baseline had written its timeout after releasing the lock, one more
        // timeout would wrongly hit 2 and skip; since the queued success won, two more are needed.
        const beforeNext = yield* Ref.get(stagingCount);
        holdPermitFinalizer = null;
        permitFinalizing = null;
        yield* Ref.set(permitWaitFast, true);
        prepStarted = yield* Deferred.make<void>();
        const afterRecovery = yield* checkpoints
          .captureBaseline({ scope: rootScope, ordinalWithinScope: 7, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(prepStarted);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(afterRecovery);
        assert.strictEqual(yield* Ref.get(stagingCount), beforeNext + 1);
      }).pipe(Effect.provide(layerTest));
    }),
);
