import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2Checkpoint,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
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
  "sets workspaceUnchanged on CheckpointRestoreError only when untouched or fully compensated",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:restore-safety"),
        threadId: ThreadId.make("thread:restore-safety"),
        runId: RunId.make("run:restore-safety:1"),
        nodeId: NodeId.make("node:restore-safety:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:restore-safety"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/t3-checkpoint-restore-safety",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const targetRef = CheckpointRef.make("refs/t3/checkpoints/restore-safety/0");
      const checkpoint: OrchestrationV2Checkpoint = {
        id: CheckpointId.make("checkpoint:restore-safety:0"),
        threadId: scope.threadId,
        scopeId: scope.id,
        runId: null,
        nodeId: scope.nodeId,
        parentCheckpointId: null,
        ordinalWithinScope: 0,
        appRunOrdinal: null,
        ref: targetRef,
        status: "ready",
        files: [],
        capturedAt: scope.createdAt,
      };
      const lockError = new VcsProcessExitError({
        operation: "GitVcsDriver.checkpoints.restoreCheckpoint",
        command: "git",
        cwd: scope.cwd,
        exitCode: 128,
        detail: GIT_INDEX_LOCKED_DETAIL,
        failureKind: "command-failed",
      });

      const runScenario = (
        mode:
          | "early-lock"
          | "late-lock-uncompensated"
          | "late-lock-compensated"
          | "late-lock-fidelity-lost",
      ) =>
        Effect.gen(function* () {
          const restoreCalls: string[] = [];
          const deletedRefs: string[] = [];
          const layerTest = CheckpointService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                IdAllocator.layer,
                layerNoTrackedFolders,
                Layer.mock(CheckpointStore.CheckpointStore)({
                  hasCheckpointRef: ({ checkpointRef }) =>
                    Effect.succeed(checkpointRef === targetRef),
                  captureCheckpoint: (input) =>
                    Effect.sync(() => {
                      if (input.indexCheckpointRef !== undefined) {
                        input.onConfirmedIndexCaptured?.();
                      }
                      if (input.recoveryFidelity !== undefined) {
                        input.onConfirmedFidelityCaptured?.();
                      }
                      return null;
                    }),
                  restoreCheckpoint: (input) => {
                    restoreCalls.push(input.checkpointRef);
                    if (input.checkpointRef === targetRef) {
                      if (mode === "early-lock") {
                        input.onConfirmedWorkspaceUnchanged?.();
                      } else if (input.preserveIgnoredFiles === true) {
                        input.onConfirmedIgnoredFilesPreserved?.();
                      }
                      return Effect.fail(lockError);
                    }
                    if (mode === "late-lock-uncompensated") {
                      return Effect.fail(lockError);
                    }
                    if (input.preserveIgnoredFiles === true) {
                      input.onConfirmedIgnoredFilesPreserved?.();
                    }
                    if (input.indexCheckpointRef !== undefined) {
                      input.onConfirmedIndexRestored?.();
                    }
                    if (
                      input.recoveryFidelity !== undefined &&
                      mode !== "late-lock-fidelity-lost"
                    ) {
                      input.onConfirmedFidelityRestored?.();
                    }
                    return Effect.succeed(true);
                  },
                  deleteCheckpointRefs: ({ checkpointRefs }) =>
                    Effect.sync(() => {
                      deletedRefs.push(...checkpointRefs);
                    }),
                }),
              ),
            ),
            Layer.provideMerge(NodeCrypto.layer),
          );
          const error = yield* Effect.gen(function* () {
            const checkpoints = yield* CheckpointService.CheckpointServiceV2;
            return yield* checkpoints
              .restore({ targets: [{ scope, checkpoint }], scopes: [scope] })
              .pipe(Effect.flip);
          }).pipe(Effect.provide(layerTest));
          return { error, restoreCalls, deletedRefs };
        });

      const early = yield* runScenario("early-lock");
      assert.equal(early.error._tag, "CheckpointRestoreError");
      if (early.error._tag === "CheckpointRestoreError") {
        assert.isTrue(early.error.workspaceUnchanged);
      }
      assert.deepEqual(early.restoreCalls, [targetRef]);
      assert.equal(early.deletedRefs.length, 2);

      const uncompensated = yield* runScenario("late-lock-uncompensated");
      assert.equal(uncompensated.error._tag, "CheckpointRestoreError");
      if (uncompensated.error._tag === "CheckpointRestoreError") {
        assert.isFalse(uncompensated.error.workspaceUnchanged);
      }
      assert.equal(uncompensated.restoreCalls.length, 2);
      // Pre-rewind refs must be retained when compensation fails.
      assert.deepEqual(uncompensated.deletedRefs, []);

      const fidelityLost = yield* runScenario("late-lock-fidelity-lost");
      assert.equal(fidelityLost.error._tag, "CheckpointRestoreError");
      if (fidelityLost.error._tag === "CheckpointRestoreError") {
        assert.isFalse(fidelityLost.error.workspaceUnchanged);
      }
      assert.equal(fidelityLost.restoreCalls.length, 2);
      // Pre-rewind refs must be retained when fidelity verification cannot be confirmed.
      assert.deepEqual(fidelityLost.deletedRefs, []);

      const compensated = yield* runScenario("late-lock-compensated");
      assert.equal(compensated.error._tag, "CheckpointRestoreError");
      if (compensated.error._tag === "CheckpointRestoreError") {
        assert.isTrue(compensated.error.workspaceUnchanged);
      }
      assert.equal(compensated.restoreCalls.length, 2);
      assert.equal(compensated.deletedRefs.length, 2);
    }),
);

const makeRealCheckpointServiceLayer = (
  vcsProcess: Layer.Layer<VcsProcess.VcsProcess>,
  repoRoot: string,
  prefix: string,
) => {
  const layerStore = CheckpointStore.layer.pipe(
    Layer.provide(
      VcsDriverRegistry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            vcsProcess,
            ServerConfig.ServerConfig.layerTest(repoRoot, { prefix }),
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
    ),
  );
  return CheckpointService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(layerStore, IdAllocator.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(layerNoTrackedFolders, NodeCrypto.layer)),
      ),
    ),
  );
};

it.live(
  "preserves recovery refs and reports workspaceUnchanged false on submodule capture or compensation failures",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      let failSubmoduleCapture = false;
      let lockSubmoduleOnCompensation = false;
      let subCwd = "";

      const customVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) => {
          if (
            failSubmoduleCapture &&
            subCwd !== "" &&
            input.cwd === subCwd &&
            input.args.includes("update-ref") &&
            !input.args.includes("-d")
          ) {
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 128,
                detail: "simulated submodule capture error",
                failureKind: "command-failed",
              }),
            );
          }
          if (
            lockSubmoduleOnCompensation &&
            subCwd !== "" &&
            input.cwd === subCwd &&
            input.args.includes("restore")
          ) {
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 128,
                detail: GIT_INDEX_LOCKED_DETAIL,
                failureKind: "command-failed",
              }),
            );
          }
          return realVcsProcess.run(input);
        },
      });
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });
      const initRepo = Effect.fn("initCheckpointServiceTestRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "v0\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const subSrc = yield* initRepo("t3-cpsvc-sub-src-");
      const repoA = yield* initRepo("t3-cpsvc-repo-a-");
      const repoB = yield* initRepo("t3-cpsvc-repo-b-");
      yield* git(repoA, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repoA, ["commit", "-m", "add submodule"]);
      subCwd = path.join(repoA, "sub");

      const layerService = makeRealCheckpointServiceLayer(
        customVcsProcess,
        repoA,
        "t3-cpsvc-real-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:sub-a"),
          threadId: ThreadId.make("thread:sub-comp"),
          runId: RunId.make("run:sub-comp:1"),
          nodeId: NodeId.make("node:sub-comp:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:sub-comp"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:sub-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/sub-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/sub-b/0");
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        yield* store.captureCheckpoint({
          cwd: repoB,
          checkpointRef: targetRefB,
          strictSubmodules: true,
        });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:sub-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:sub-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        yield* fileSystem.writeFileString(path.join(repoA, "file.txt"), "edits-A\n");
        yield* fileSystem.writeFileString(path.join(subCwd, "file.txt"), "edits-sub\n");
        yield* fileSystem.writeFileString(path.join(repoB, "file.txt"), "edits-B\n");

        // 1. Submodule capture failure during pre-rewind snapshot aborts before modifying repo A.
        failSubmoduleCapture = true;
        const captureErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        failSubmoduleCapture = false;
        assert.equal(captureErr._tag, "CheckpointRestoreError");
        assert.equal(yield* fileSystem.readFileString(path.join(repoA, "file.txt")), "edits-A\n");
        assert.equal(
          yield* fileSystem.readFileString(path.join(subCwd, "file.txt")),
          "edits-sub\n",
        );
      }).pipe(Effect.provide(layerService));

      // Run case 2 with VcsProcess failing submodule restore only when restoring pre-rewind-attempts refs.
      const compVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) => {
          if (
            input.cwd === subCwd &&
            input.args.includes("restore") &&
            lockSubmoduleOnCompensation
          ) {
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 128,
                detail: GIT_INDEX_LOCKED_DETAIL,
                failureKind: "command-failed",
              }),
            );
          }
          if (input.cwd === repoB && input.args.includes("restore")) {
            // Once target restore reaches repoB (after repoA + sub restored), arm submodule compensation failure.
            lockSubmoduleOnCompensation = true;
          }
          return realVcsProcess.run(input);
        },
      });
      const layerComp = makeRealCheckpointServiceLayer(compVcsProcess, repoA, "t3-cpsvc-comp-");

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:sub-a"),
          threadId: ThreadId.make("thread:sub-comp"),
          runId: RunId.make("run:sub-comp:1"),
          nodeId: NodeId.make("node:sub-comp:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:sub-comp"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:sub-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/sub-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/sub-b/0");
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:sub-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:sub-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        const repoBLock = path.join(repoB, ".git", "index.lock");
        yield* fileSystem.writeFileString(repoBLock, "");
        const compErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        yield* fileSystem.remove(repoBLock);

        assert.equal(compErr._tag, "CheckpointRestoreError");
        if (compErr._tag === "CheckpointRestoreError") {
          assert.isFalse(compErr.workspaceUnchanged);
        }
        // Repo A's root compensated back to edits-A, while its submodule still holds the rewind target v0.
        assert.equal(yield* fileSystem.readFileString(path.join(repoA, "file.txt")), "edits-A\n");
        assert.equal(yield* fileSystem.readFileString(path.join(subCwd, "file.txt")), "v0\n");
        // Repo A's per-attempt recovery ref must be preserved on both root and submodule; Repo B's was cleaned up.
        const rootRecoveryRefs = (yield* git(repoA, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3/orchestration-v2/",
        ])).stdout
          .split("\n")
          .filter((line) => line.includes("/pre-rewind-attempts/"));
        const subRecoveryRefs = (yield* git(subCwd, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3/orchestration-v2/",
        ])).stdout
          .split("\n")
          .filter((line) => line.includes("/pre-rewind-attempts/"));
        const repoBRecoveryRefs = (yield* git(repoB, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3/orchestration-v2/",
        ])).stdout
          .split("\n")
          .filter((line) => line.includes("/pre-rewind-attempts/"));
        assert.equal(rootRecoveryRefs.length, 1);
        assert.deepEqual(subRecoveryRefs, rootRecoveryRefs);
        assert.deepEqual(repoBRecoveryRefs, []);
      }).pipe(Effect.provide(layerComp));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "allocates independent per-attempt recovery refs so stale recovery snapshots never overwrite newer edits or get deleted",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });
      const initRepo = Effect.fn("initRecoveryRefRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "v0\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });
      const repoA = yield* initRepo("t3-recovery-ref-a-");
      const repoB = yield* initRepo("t3-recovery-ref-b-");

      let failRepoACompensation = false;
      let repoACompensationArmed = false;
      const customVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) => {
          if (
            failRepoACompensation &&
            repoACompensationArmed &&
            input.cwd === repoA &&
            input.args.includes("restore")
          ) {
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 128,
                detail: GIT_INDEX_LOCKED_DETAIL,
                failureKind: "command-failed",
              }),
            );
          }
          if (input.cwd === repoB && input.args.includes("restore")) {
            repoACompensationArmed = true;
          }
          return realVcsProcess.run(input);
        },
      });
      const layerService = makeRealCheckpointServiceLayer(
        customVcsProcess,
        repoA,
        "t3-recovery-refs-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:per-attempt-a"),
          threadId: ThreadId.make("thread:per-attempt"),
          runId: RunId.make("run:per-attempt:1"),
          nodeId: NodeId.make("node:per-attempt:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:per-attempt"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:per-attempt-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/per-attempt-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/per-attempt-b/0");
        yield* store.captureCheckpoint({ cwd: repoA, checkpointRef: targetRefA });
        yield* store.captureCheckpoint({ cwd: repoB, checkpointRef: targetRefB });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:per-attempt-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:per-attempt-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };
        const listRecoveryRefs = () =>
          git(repoA, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
            Effect.map((result) =>
              result.stdout.split("\n").filter((line) => line.includes("/pre-rewind-attempts/")),
            ),
          );

        // 1. User makes edits A; first rewind fails on repoB AND fails compensation on repoA -> leaves unresolved ref A.
        yield* fileSystem.writeFileString(path.join(repoA, "file.txt"), "edits-A\n");
        const repoBLock = path.join(repoB, ".git", "index.lock");
        yield* fileSystem.writeFileString(repoBLock, "");
        failRepoACompensation = true;
        repoACompensationArmed = false;
        const firstErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        assert.equal(firstErr._tag, "CheckpointRestoreError");
        if (firstErr._tag === "CheckpointRestoreError") {
          assert.isFalse(firstErr.workspaceUnchanged);
        }
        const refsAfterFirst = yield* listRecoveryRefs();
        assert.equal(refsAfterFirst.length, 1);
        const unresolvedRefA = refsAfterFirst[0]!;
        assert.equal(
          (yield* git(repoA, ["show", `${unresolvedRefA}:file.txt`])).stdout,
          "edits-A\n",
        );

        // Also seed a legacy fixed pre-rewind ref (same parent namespace) to ensure zero D/F ref conflict.
        const legacyPreRewindRef = unresolvedRefA.replace(
          /\/pre-rewind-attempts\/[^/]+$/,
          "/pre-rewind",
        );
        yield* git(repoA, ["update-ref", legacyPreRewindRef, unresolvedRefA]);

        // 2. User makes new edits B; second rewind fails on repoB, compensates cleanly -> must restore B (not A)
        //    and delete only its own ref while preserving unresolved ref A and the legacy ref.
        yield* fileSystem.writeFileString(path.join(repoA, "file.txt"), "edits-B\n");
        failRepoACompensation = false;
        repoACompensationArmed = false;
        const secondErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        assert.equal(secondErr._tag, "CheckpointRestoreError");
        if (secondErr._tag === "CheckpointRestoreError") {
          assert.isTrue(secondErr.workspaceUnchanged);
        }
        assert.equal(yield* fileSystem.readFileString(path.join(repoA, "file.txt")), "edits-B\n");
        assert.deepEqual(yield* listRecoveryRefs(), [unresolvedRefA]);
        assert.isTrue(
          yield* store.hasCheckpointRef({
            cwd: repoA,
            checkpointRef: CheckpointRef.make(legacyPreRewindRef),
          }),
        );

        // 3. Third rewind succeeds after lock clears -> deletes only its own ref and preserves unresolved ref A.
        yield* fileSystem.remove(repoBLock);
        yield* checkpoints.restore({
          targets: [
            { scope: scopeA, checkpoint: checkpointA },
            { scope: scopeB, checkpoint: checkpointB },
          ],
          scopes: [scopeA, scopeB],
        });
        assert.equal(yield* fileSystem.readFileString(path.join(repoA, "file.txt")), "v0\n");
        assert.deepEqual(yield* listRecoveryRefs(), [unresolvedRefA]);
        assert.isTrue(
          yield* store.hasCheckpointRef({
            cwd: repoA,
            checkpointRef: CheckpointRef.make(legacyPreRewindRef),
          }),
        );
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "preserves ignored files and distinct staged vs working contents across compensation, and retains refs with workspaceUnchanged false when full recovery is uncertain",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });
      const initRepo = Effect.fn("initIndexRecoveryRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n");
        yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "base\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const subSrc = yield* initRepo("t3-idx-sub-src-");
      const repoA = yield* initRepo("t3-idx-repo-a-");
      const repoB = yield* initRepo("t3-idx-repo-b-");
      yield* git(repoA, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repoA, ["commit", "-m", "add submodule"]);
      const subCwd = path.join(repoA, "sub");

      const layerService = makeRealCheckpointServiceLayer(
        Layer.succeed(VcsProcess.VcsProcess, realVcsProcess),
        repoA,
        "t3-idx-recovery-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:idx-a"),
          threadId: ThreadId.make("thread:idx-recovery"),
          runId: RunId.make("run:idx-recovery:1"),
          nodeId: NodeId.make("node:idx-recovery:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:idx-recovery"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:idx-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/idx-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/idx-b/0");
        // Baseline has `.gitignore` = `*.log\n` (does NOT ignore `.env`).
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        yield* store.captureCheckpoint({
          cwd: repoB,
          checkpointRef: targetRefB,
          strictSubmodules: true,
        });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:idx-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:idx-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        const listRefs = (cwd: string, needle: string) =>
          git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
            Effect.map((result) =>
              result.stdout.split("\n").filter((line) => line.includes(needle)),
            ),
          );

        // 1. Repo A (and its submodule) have ignored `.env` + distinct staged vs working contents.
        //    Repo B holds index.lock -> rewind across `.gitignore` change fails & compensates cleanly.
        yield* fileSystem.writeFileString(path.join(repoA, ".gitignore"), "*.log\n.env\n");
        yield* fileSystem.writeFileString(path.join(repoA, ".env"), "SECRET=keep-me\n");
        yield* fileSystem.writeFileString(path.join(repoA, "tracked.txt"), "staged-v1\n");
        yield* git(repoA, ["add", ".gitignore", "tracked.txt"]);
        yield* fileSystem.writeFileString(path.join(repoA, "tracked.txt"), "working-v2\n");
        yield* fileSystem.writeFileString(path.join(repoA, "staged-only.txt"), "staged-only\n");
        yield* git(repoA, ["add", "staged-only.txt"]);
        yield* fileSystem.remove(path.join(repoA, "staged-only.txt"));

        yield* fileSystem.writeFileString(path.join(subCwd, ".gitignore"), "*.log\n.env\n");
        yield* fileSystem.writeFileString(path.join(subCwd, ".env"), "SUB_SECRET=keep-sub\n");
        yield* fileSystem.writeFileString(path.join(subCwd, "tracked.txt"), "sub-staged\n");
        yield* git(subCwd, ["add", ".gitignore", "tracked.txt"]);
        yield* fileSystem.writeFileString(path.join(subCwd, "tracked.txt"), "sub-working\n");

        const repoBLock = path.join(repoB, ".git", "index.lock");
        yield* fileSystem.writeFileString(repoBLock, "");
        const compensatedErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);

        assert.equal(compensatedErr._tag, "CheckpointRestoreError");
        if (compensatedErr._tag === "CheckpointRestoreError") {
          assert.isTrue(compensatedErr.workspaceUnchanged);
        }
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoA, ".env")),
          "SECRET=keep-me\n",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoA, "tracked.txt")),
          "working-v2\n",
        );
        assert.equal((yield* git(repoA, ["show", ":tracked.txt"])).stdout, "staged-v1\n");
        assert.equal((yield* git(repoA, ["show", ":staged-only.txt"])).stdout, "staged-only\n");
        assert.isFalse(yield* fileSystem.exists(path.join(repoA, "staged-only.txt")));

        assert.equal(
          yield* fileSystem.readFileString(path.join(subCwd, ".env")),
          "SUB_SECRET=keep-sub\n",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(subCwd, "tracked.txt")),
          "sub-working\n",
        );
        assert.equal((yield* git(subCwd, ["show", ":tracked.txt"])).stdout, "sub-staged\n");
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-index-attempts/"), []);

        // 2. Force-added ignored file with distinct working-tree content is preserved faithfully
        //    under compensation (both staged blob in index AND distinct working copy on disk).
        yield* fileSystem.writeFileString(path.join(repoA, "forced.log"), "forced-staged-v1\n");
        yield* git(repoA, ["add", "-f", "forced.log"]);
        yield* fileSystem.writeFileString(path.join(repoA, "forced.log"), "forced-working-v2\n");
        const forcedCompErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        assert.equal(forcedCompErr._tag, "CheckpointRestoreError");
        if (forcedCompErr._tag === "CheckpointRestoreError") {
          assert.isTrue(forcedCompErr.workspaceUnchanged);
        }
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoA, "forced.log")),
          "forced-working-v2\n",
        );
        assert.equal((yield* git(repoA, ["show", ":forced.log"])).stdout, "forced-staged-v1\n");
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
        yield* git(repoA, ["rm", "-f", "forced.log"]);

        // 3. Unreadable (0o000) untracked file fails closed during pre-rewind snapshot capture
        //    BEFORE mutating any repository and leaves the unreadable file untouched.
        const unreadablePath = path.join(repoA, "unreadable-untracked.txt");
        yield* fileSystem.writeFileString(unreadablePath, "keep-unreadable\n");
        yield* fileSystem.chmod(unreadablePath, 0o000);
        const unreadableErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(
            Effect.flip,
            Effect.ensuring(fileSystem.chmod(unreadablePath, 0o644).pipe(Effect.ignore)),
          );
        assert.equal(unreadableErr._tag, "CheckpointRestoreError");
        if (unreadableErr._tag === "CheckpointRestoreError") {
          assert.isTrue(unreadableErr.workspaceUnchanged);
        }
        assert.equal(yield* fileSystem.readFileString(unreadablePath), "keep-unreadable\n");
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoA, "tracked.txt")),
          "working-v2\n",
        );
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
        yield* fileSystem.remove(unreadablePath);

        // 4. Unmerged index (conflict) fails closed in pre-rewind snapshot capture BEFORE mutating
        //    Repo A or Repo B, keeping conflict state intact with zero dangling recovery refs.
        yield* git(repoA, ["reset", "--hard", "HEAD"]);
        yield* git(repoA, ["checkout", "-b", "conflict-branch"]);
        yield* fileSystem.writeFileString(path.join(repoA, "tracked.txt"), "branch-side\n");
        yield* git(repoA, ["commit", "-am", "branch edit"]);
        yield* git(repoA, ["checkout", "main"]);
        yield* fileSystem.writeFileString(path.join(repoA, "tracked.txt"), "main-side\n");
        yield* git(repoA, ["commit", "-am", "main edit"]);
        yield* realVcsProcess.run({
          operation: "test.git",
          command: "git",
          cwd: repoA,
          args: ["merge", "conflict-branch"],
          allowNonZeroExit: true,
        });
        const conflictContentsBefore = yield* fileSystem.readFileString(
          path.join(repoA, "tracked.txt"),
        );

        const uncertainErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        yield* fileSystem.remove(repoBLock);

        assert.equal(uncertainErr._tag, "CheckpointRestoreError");
        if (uncertainErr._tag === "CheckpointRestoreError") {
          assert.isTrue(uncertainErr.workspaceUnchanged);
        }
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoA, "tracked.txt")),
          conflictContentsBefore,
        );
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);

        // 5. Ignored-file collision: target checkpoint tracks `.env`, which is currently untracked
        //    and ignored -> refused in preflight BEFORE mutating files, preserving `.env` intact.
        yield* git(repoA, ["merge", "--abort"]);
        yield* git(repoA, ["reset", "--hard", "HEAD"]);
        yield* fileSystem.writeFileString(path.join(repoA, ".gitignore"), "*.log\n");
        yield* fileSystem.writeFileString(path.join(repoA, ".env"), "TEMPLATE=1\n");
        yield* git(repoA, ["add", ".gitignore", ".env"]);
        yield* git(repoA, ["commit", "-m", "track env"]);
        const trackedEnvTargetRef = CheckpointRef.make("refs/t3/checkpoints/idx-a/tracked-env");
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: trackedEnvTargetRef,
          strictSubmodules: true,
        });
        const trackedEnvCheckpoint: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:idx-a:tracked-env"),
          ref: trackedEnvTargetRef,
        };
        yield* git(repoA, ["rm", "--cached", ".env"]);
        yield* fileSystem.writeFileString(path.join(repoA, ".gitignore"), "*.log\n.env\n");
        yield* fileSystem.writeFileString(path.join(repoA, ".env"), "LOCAL_SECRET=live\n");
        yield* git(repoA, ["add", ".gitignore"]);
        yield* git(repoA, ["commit", "-m", "ignore env"]);

        yield* fileSystem.writeFileString(repoBLock, "");
        const ignoredCollisionErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: trackedEnvCheckpoint },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        yield* fileSystem.remove(repoBLock);

        assert.equal(ignoredCollisionErr._tag, "CheckpointRestoreError");
        if (ignoredCollisionErr._tag === "CheckpointRestoreError") {
          assert.isTrue(ignoredCollisionErr.workspaceUnchanged);
        }
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoA, ".env")),
          "LOCAL_SECRET=live\n",
        );
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "preflights, snapshots, and compensates a populated dirty submodule staged for deletion (git rm --cached)",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });
      const initRepo = Effect.fn("initStagedSubmoduleDeleteRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "base\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const subSrc = yield* initRepo("t3-rm-sub-src-");
      const repoA = yield* initRepo("t3-rm-repo-a-");
      const repoB = yield* initRepo("t3-rm-repo-b-");
      yield* git(repoA, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repoA, ["commit", "-m", "add submodule"]);
      const subCwd = path.join(repoA, "sub");

      const listRefs = (cwd: string, needle: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) => result.stdout.split("\n").filter((line) => line.includes(needle))),
        );

      const layerService = makeRealCheckpointServiceLayer(
        Layer.succeed(VcsProcess.VcsProcess, realVcsProcess),
        repoA,
        "t3-rm-sub-recovery-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:rm-sub-a"),
          threadId: ThreadId.make("thread:rm-sub"),
          runId: RunId.make("run:rm-sub:1"),
          nodeId: NodeId.make("node:rm-sub:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:rm-sub"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:rm-sub-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/rm-sub-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/rm-sub-b/0");
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        yield* store.captureCheckpoint({
          cwd: repoB,
          checkpointRef: targetRefB,
          strictSubmodules: true,
        });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:rm-sub-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:rm-sub-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        // Stage deletion of the submodule (`git rm --cached sub`) while leaving `sub` populated and dirty.
        yield* fileSystem.writeFileString(path.join(repoA, "file.txt"), "root-edit\n");
        yield* fileSystem.writeFileString(path.join(subCwd, "file.txt"), "sub-staged\n");
        yield* git(subCwd, ["add", "file.txt"]);
        yield* fileSystem.writeFileString(path.join(subCwd, "file.txt"), "sub-working-dirty\n");
        yield* git(repoA, ["rm", "--cached", "sub"]);

        // 1. Clean compensation when Repo B is locked: preserves `sub`'s working+staged edits AND
        //    preserves `git rm --cached sub` in Repo A's index, cleaning up all recovery refs.
        const repoBLock = path.join(repoB, ".git", "index.lock");
        yield* fileSystem.writeFileString(repoBLock, "");
        const cleanCompErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        assert.equal(cleanCompErr._tag, "CheckpointRestoreError");
        if (cleanCompErr._tag === "CheckpointRestoreError") {
          assert.isTrue(cleanCompErr.workspaceUnchanged);
        }
        assert.equal(yield* fileSystem.readFileString(path.join(repoA, "file.txt")), "root-edit\n");
        assert.equal(
          yield* fileSystem.readFileString(path.join(subCwd, "file.txt")),
          "sub-working-dirty\n",
        );
        assert.equal((yield* git(subCwd, ["show", ":file.txt"])).stdout, "sub-staged\n");
        assert.equal(
          (yield* git(repoA, ["diff", "--cached", "--name-status"])).stdout.trim(),
          "D\tsub",
        );
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-index-attempts/"), []);
      }).pipe(Effect.provide(layerService));

      // 2. When `sub` fails during compensation, must report workspaceUnchanged: false and
      //    retain recovery refs in BOTH root and `sub`!
      let armed = false;
      const armedVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) => {
          if (armed && input.cwd === subCwd && input.args.includes("restore")) {
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 128,
                detail: GIT_INDEX_LOCKED_DETAIL,
                failureKind: "command-failed",
              }),
            );
          }
          if (input.cwd === repoB && input.args.includes("restore")) {
            armed = true;
          }
          return realVcsProcess.run(input);
        },
      });
      const armedLayer = makeRealCheckpointServiceLayer(
        armedVcsProcess,
        repoA,
        "t3-rm-sub-failed-comp-",
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:rm-sub-a"),
          threadId: ThreadId.make("thread:rm-sub"),
          runId: RunId.make("run:rm-sub:1"),
          nodeId: NodeId.make("node:rm-sub:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:rm-sub"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:rm-sub-b"),
          kind: "manual",
          cwd: repoB,
        };
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:rm-sub-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/t3/checkpoints/rm-sub-a/0"),
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:rm-sub-b:0"),
          scopeId: scopeB.id,
          ref: CheckpointRef.make("refs/t3/checkpoints/rm-sub-b/0"),
        };
        const repoBLock = path.join(repoB, ".git", "index.lock");
        const failedCompErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        yield* fileSystem.remove(repoBLock);
        assert.isTrue(armed);
        assert.equal(failedCompErr._tag, "CheckpointRestoreError");
        if (failedCompErr._tag === "CheckpointRestoreError") {
          assert.isFalse(failedCompErr.workspaceUnchanged);
        }
        assert.equal(
          (yield* git(repoA, ["diff", "--cached", "--name-status"])).stdout.trim(),
          "D\tsub",
        );
        // Recovery refs must be retained on BOTH root and the staged-deleted submodule!
        assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-attempts/"), 1);
        assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), 1);
        assert.lengthOf(yield* listRefs(subCwd, "/pre-rewind-attempts/"), 1);
        assert.lengthOf(yield* listRefs(subCwd, "/pre-rewind-index-attempts/"), 1);
      }).pipe(Effect.provide(armedLayer));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "preserves CRLF bytes, 0600 permissions on force-added ignored files, and git add -N intent-to-add entries during compensation, and refuses workspaceUnchanged when fidelity verification fails",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });
      const initRepo = Effect.fn("initFidelityRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        // Enable CRLF normalization so naive Git capture/restore would mangle CRLF to LF.
        yield* git(cwd, ["config", "core.autocrlf", "input"]);
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n");
        yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "base\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const subSrc = yield* initRepo("t3-fid-sub-src-");
      const repoA = yield* initRepo("t3-fid-repo-a-");
      const repoB = yield* initRepo("t3-fid-repo-b-");
      yield* git(repoA, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repoA, ["commit", "-m", "add submodule"]);
      const subCwd = path.join(repoA, "sub");

      const listRefs = (cwd: string, needle: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) => result.stdout.split("\n").filter((line) => line.includes(needle))),
        );

      let tamperBeforeVerify = false;
      let compensationRestoreSeen = false;
      const customVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.gen(function* () {
            if (
              tamperBeforeVerify &&
              input.cwd === repoA &&
              input.args.includes("restore") &&
              input.args.some((arg) => arg.includes("core.autocrlf=false"))
            ) {
              compensationRestoreSeen = true;
            }
            if (
              tamperBeforeVerify &&
              compensationRestoreSeen &&
              input.cwd === repoA &&
              input.args.includes("ls-files") &&
              input.args.includes("--others") &&
              input.args.includes("--exclude-standard")
            ) {
              // Simulate external permission/content drift right before fidelity verification.
              yield* fileSystem.chmod(path.join(repoA, "forced.log"), 0o644).pipe(Effect.ignore);
            }
            return yield* realVcsProcess.run(input);
          }),
      });

      const layerService = makeRealCheckpointServiceLayer(
        customVcsProcess,
        repoA,
        "t3-fid-recovery-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:fid-a"),
          threadId: ThreadId.make("thread:fid"),
          runId: RunId.make("run:fid:1"),
          nodeId: NodeId.make("node:fid:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:fid"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:fid-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/fid-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/fid-b/0");
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        yield* store.captureCheckpoint({
          cwd: repoB,
          checkpointRef: targetRefB,
          strictSubmodules: true,
        });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:fid-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:fid-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        // Setup CRLF + 0600 force-added ignored file AND `git add -N` intent-to-add entry in both root and submodule.
        const forcedPath = path.join(repoA, "forced.log");
        const itaPath = path.join(repoA, "ita.txt");
        const subForcedPath = path.join(subCwd, "sub-forced.log");
        const subItaPath = path.join(subCwd, "sub-ita.txt");

        yield* fileSystem.writeFileString(forcedPath, "STAGED=1\r\n");
        yield* fileSystem.chmod(forcedPath, 0o600);
        yield* git(repoA, ["add", "-f", "forced.log"]);
        yield* fileSystem.writeFileString(forcedPath, "LINE1\r\nLINE2\r\n");
        yield* fileSystem.chmod(forcedPath, 0o600);

        yield* fileSystem.writeFileString(itaPath, "ITA_BODY\r\n");
        yield* fileSystem.chmod(itaPath, 0o600);
        yield* git(repoA, ["add", "-N", "ita.txt"]);

        yield* fileSystem.writeFileString(subForcedPath, "SUB_CRLF\r\n");
        yield* fileSystem.chmod(subForcedPath, 0o600);
        yield* git(subCwd, ["add", "-f", "sub-forced.log"]);
        yield* fileSystem.writeFileString(subItaPath, "SUB_ITA\r\n");
        yield* fileSystem.chmod(subItaPath, 0o600);
        yield* git(subCwd, ["add", "-N", "sub-ita.txt"]);

        // 1. Repo B is locked -> compensation restores exact CRLF bytes, 0600 mode, and `git add -N` state.
        const repoBLock = path.join(repoB, ".git", "index.lock");
        yield* fileSystem.writeFileString(repoBLock, "");
        const compErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);

        assert.equal(compErr._tag, "CheckpointRestoreError");
        if (compErr._tag === "CheckpointRestoreError") {
          assert.isTrue(compErr.workspaceUnchanged);
        }
        assert.equal(yield* fileSystem.readFileString(forcedPath), "LINE1\r\nLINE2\r\n");
        assert.equal((yield* fileSystem.stat(forcedPath)).mode & 0o7777, 0o600);
        assert.equal(yield* fileSystem.readFileString(itaPath), "ITA_BODY\r\n");
        assert.equal((yield* fileSystem.stat(itaPath)).mode & 0o7777, 0o600);
        const rootPorcelain = (yield* git(repoA, ["status", "--porcelain=v1", "-uall"])).stdout;
        assert.include(rootPorcelain, " A ita.txt\n");
        assert.notInclude(rootPorcelain, "?? ita.txt");

        assert.equal(yield* fileSystem.readFileString(subForcedPath), "SUB_CRLF\r\n");
        assert.equal((yield* fileSystem.stat(subForcedPath)).mode & 0o7777, 0o600);
        const subPorcelain = (yield* git(subCwd, ["status", "--porcelain=v1", "-uall"])).stdout;
        assert.include(subPorcelain, " A sub-ita.txt\n");
        assert.notInclude(subPorcelain, "?? sub-ita.txt");
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-attempts/"), []);

        // 2. When fidelity verification detects drift (0600 widened to 0644 before verify),
        //    compensation MUST report workspaceUnchanged: false and preserve recovery refs.
        tamperBeforeVerify = true;
        compensationRestoreSeen = false;
        const tamperedErr = yield* checkpoints
          .restore({
            targets: [
              { scope: scopeA, checkpoint: checkpointA },
              { scope: scopeB, checkpoint: checkpointB },
            ],
            scopes: [scopeA, scopeB],
          })
          .pipe(Effect.flip);
        tamperBeforeVerify = false;
        yield* fileSystem.remove(repoBLock);

        assert.isTrue(compensationRestoreSeen);
        assert.equal(tamperedErr._tag, "CheckpointRestoreError");
        if (tamperedErr._tag === "CheckpointRestoreError") {
          assert.isFalse(tamperedErr.workspaceUnchanged);
        }
        assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-attempts/"), 1);
        assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), 1);
        assert.lengthOf(yield* listRefs(subCwd, "/pre-rewind-attempts/"), 1);
        assert.lengthOf(yield* listRefs(subCwd, "/pre-rewind-index-attempts/"), 1);
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "preserves directory modes, empty directories, initially-clean tracked files, ancestor symlinks, post-prepare edits, and newly-ignored untracked files across compensation",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-full-fid-" });
      const repoA = path.join(parentDir, "repo-a");
      const repoB = path.join(parentDir, "repo-b");
      const outside = path.join(parentDir, "outside");
      const outsideNewDir = path.join(outside, "newdir");
      yield* fileSystem.makeDirectory(outsideNewDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(outsideNewDir, "keep.txt"), "outside-precious\n");

      const initRepo = Effect.fn("initFullFidelityRepo")(function* (cwd: string) {
        yield* fileSystem.makeDirectory(cwd, { recursive: true });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n*.tmp\n");
        yield* fileSystem.writeFileString(path.join(cwd, "clean-tracked.txt"), "clean-base\n");
        yield* fileSystem.makeDirectory(path.join(cwd, "data", "newdir"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(cwd, "data", "newdir", "target.txt"),
          "target-data\n",
        );
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
      });

      yield* initRepo(repoA);
      yield* initRepo(repoB);

      const listRefs = (cwd: string, needle: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) => result.stdout.split("\n").filter((line) => line.includes(needle))),
        );

      type VerifyTamperKind = "none" | "dir-mode" | "empty-dir" | "clean-tracked";
      let verifyTamper: VerifyTamperKind = "none";
      let compensationRestoreSeen = false;
      const customVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.gen(function* () {
            if (
              verifyTamper !== "none" &&
              input.cwd === repoA &&
              input.args.includes("restore") &&
              input.args.some((arg) => arg.includes("core.autocrlf=false"))
            ) {
              compensationRestoreSeen = true;
            }
            if (
              verifyTamper !== "none" &&
              compensationRestoreSeen &&
              input.cwd === repoA &&
              input.args.includes("ls-files") &&
              input.args.includes("--others") &&
              input.args.includes("--exclude-standard")
            ) {
              if (verifyTamper === "dir-mode") {
                yield* fileSystem.chmod(path.join(repoA, "private"), 0o775).pipe(Effect.ignore);
              } else if (verifyTamper === "empty-dir") {
                yield* fileSystem
                  .remove(path.join(repoA, "empty-dir"), { recursive: true, force: true })
                  .pipe(Effect.ignore);
              } else if (verifyTamper === "clean-tracked") {
                yield* fileSystem
                  .writeFileString(path.join(repoA, "clean-tracked.txt"), "tampered-clean\n")
                  .pipe(Effect.ignore);
              }
            }
            return yield* realVcsProcess.run(input);
          }),
      });

      const layerService = makeRealCheckpointServiceLayer(
        customVcsProcess,
        repoA,
        "t3-full-fid-svc-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:full-fid-a"),
          threadId: ThreadId.make("thread:full-fid"),
          runId: RunId.make("run:full-fid:1"),
          nodeId: NodeId.make("node:full-fid:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:full-fid"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:full-fid-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/full-fid-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/full-fid-b/0");
        // Target checkpoint has `.gitignore` covering `*.tmp`, real dir `data/newdir/target.txt`,
        // clean `clean-tracked.txt`, and does NOT have `private/`, `readonly-dir/`, or `empty-dir/`.
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        yield* store.captureCheckpoint({
          cwd: repoB,
          checkpointRef: targetRefB,
          strictSubmodules: true,
        });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:full-fid-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:full-fid-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        // Evolve Repo A: drop `*.tmp` ignore, add `data -> ../outside`, private/readonly/empty dirs,
        // ignored `debug.log`, and untracked `notes.tmp`, keeping `clean-tracked.txt` clean at HEAD.
        yield* git(repoA, ["rm", "-r", "data"]);
        yield* fileSystem.writeFileString(path.join(repoA, ".gitignore"), "*.log\n");
        yield* fileSystem.symlink("../outside", path.join(repoA, "data"));
        yield* fileSystem.makeDirectory(path.join(repoA, "private"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(repoA, "private", "secret.txt"),
          "top-secret\n",
        );
        yield* fileSystem.makeDirectory(path.join(repoA, "readonly-dir"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(repoA, "readonly-dir", "item.txt"),
          "readonly-item\n",
        );
        yield* git(repoA, [
          "add",
          ".gitignore",
          "data",
          "private/secret.txt",
          "readonly-dir/item.txt",
        ]);
        yield* git(repoA, ["commit", "-m", "evolve repoA"]);

        yield* fileSystem.chmod(path.join(repoA, "private"), 0o700);
        yield* fileSystem.chmod(path.join(repoA, "readonly-dir"), 0o500);
        yield* fileSystem.makeDirectory(path.join(repoA, "empty-dir"), { recursive: true });
        yield* fileSystem.chmod(path.join(repoA, "empty-dir"), 0o700);
        yield* fileSystem.writeFileString(path.join(repoA, "debug.log"), "keep-ignored-log\n");
        yield* fileSystem.writeFileString(path.join(repoA, "notes.tmp"), "unsaved-notes\n");

        const repoBLock = path.join(repoB, ".git", "index.lock");
        const restoreTargets = [
          { scope: scopeA, checkpoint: checkpointA },
          { scope: scopeB, checkpoint: checkpointB },
        ];
        const scopes = [scopeA, scopeB];

        yield* Effect.gen(function* () {
          // 1. Clean compensation when Repo B is locked:
          //    - Does NOT destroy `../outside/newdir/keep.txt` via `data -> ../outside`.
          //    - Does NOT self-collide when target's `.gitignore` (`*.tmp`) covers `notes.tmp`.
          //    - Recreates `empty-dir/` (0o700), restores `private/` (0o700) & `readonly-dir/` (0o500) bottom-up.
          yield* fileSystem.writeFileString(repoBLock, "");
          const compErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes })
            .pipe(Effect.flip);
          assert.equal(compErr._tag, "CheckpointRestoreError");
          if (compErr._tag === "CheckpointRestoreError") {
            assert.isTrue(compErr.workspaceUnchanged);
          }
          assert.equal(
            yield* fileSystem.readFileString(path.join(outsideNewDir, "keep.txt")),
            "outside-precious\n",
          );
          assert.equal(yield* fileSystem.readLink(path.join(repoA, "data")), "../outside");
          assert.equal(
            yield* fileSystem.readFileString(path.join(repoA, "notes.tmp")),
            "unsaved-notes\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(repoA, "debug.log")),
            "keep-ignored-log\n",
          );
          assert.equal(yield* fileSystem.readFileString(path.join(repoA, ".gitignore")), "*.log\n");
          assert.equal((yield* fileSystem.stat(path.join(repoA, "private"))).mode & 0o7777, 0o700);
          assert.equal(
            (yield* fileSystem.stat(path.join(repoA, "readonly-dir"))).mode & 0o7777,
            0o500,
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(repoA, "readonly-dir", "item.txt")),
            "readonly-item\n",
          );
          assert.equal(
            (yield* fileSystem.stat(path.join(repoA, "empty-dir"))).mode & 0o7777,
            0o700,
          );
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);

          // 2. A file created after `prepareRestore` (during provider rewind) must survive
          //    when Repo B fails and compensation runs.
          const prepared = yield* checkpoints.prepareRestore({ targets: restoreTargets, scopes });
          const createdAfterPrepare = path.join(repoA, "created-after-prepare.txt");
          yield* fileSystem.writeFileString(createdAfterPrepare, "must-survive\n");
          const postPrepareErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes, prepared })
            .pipe(Effect.flip);
          assert.equal(postPrepareErr._tag, "CheckpointRestoreError");
          if (postPrepareErr._tag === "CheckpointRestoreError") {
            assert.isTrue(postPrepareErr.workspaceUnchanged);
          }
          assert.equal(yield* fileSystem.readFileString(createdAfterPrepare), "must-survive\n");
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
          yield* fileSystem.remove(createdAfterPrepare);

          // 2b. Unsafe change (0o000 unreadable file) created AFTER `prepareRestore` fails closed
          //     BEFORE mutating any repository and cleans up superseded prepared recovery refs.
          const preparedForUnsafe = yield* checkpoints.prepareRestore({
            targets: restoreTargets,
            scopes,
          });
          const unreadableAfterPrepare = path.join(repoA, "unreadable-after-prepare.txt");
          yield* fileSystem.writeFileString(unreadableAfterPrepare, "secret-after-prepare\n");
          yield* fileSystem.chmod(unreadableAfterPrepare, 0o000);
          const unsafeAfterPrepareErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes, prepared: preparedForUnsafe })
            .pipe(
              Effect.flip,
              Effect.ensuring(fileSystem.chmod(unreadableAfterPrepare, 0o644).pipe(Effect.ignore)),
            );
          assert.equal(unsafeAfterPrepareErr._tag, "CheckpointRestoreError");
          if (unsafeAfterPrepareErr._tag === "CheckpointRestoreError") {
            assert.isTrue(unsafeAfterPrepareErr.workspaceUnchanged);
          }
          assert.equal(
            yield* fileSystem.readFileString(unreadableAfterPrepare),
            "secret-after-prepare\n",
          );
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
          yield* fileSystem.remove(unreadableAfterPrepare);

          // 3. Drift right before verification (0700->0775 dir mode, missing empty dir, or clean
          //    tracked file edit) must return workspaceUnchanged: false and retain recovery refs.
          for (const tamperKind of ["dir-mode", "empty-dir", "clean-tracked"] as const) {
            // Reset any prior tamper and prior retained recovery refs before each case.
            for (const ref of yield* listRefs(repoA, "/pre-rewind-")) {
              yield* git(repoA, ["update-ref", "-d", ref]);
            }
            yield* fileSystem.chmod(path.join(repoA, "private"), 0o700);
            yield* fileSystem.makeDirectory(path.join(repoA, "empty-dir"), { recursive: true });
            yield* fileSystem.chmod(path.join(repoA, "empty-dir"), 0o700);
            yield* fileSystem.writeFileString(
              path.join(repoA, "clean-tracked.txt"),
              "clean-base\n",
            );

            verifyTamper = tamperKind;
            compensationRestoreSeen = false;
            const driftErr = yield* checkpoints
              .restore({ targets: restoreTargets, scopes })
              .pipe(Effect.flip);
            verifyTamper = "none";

            assert.isTrue(compensationRestoreSeen);
            assert.equal(driftErr._tag, "CheckpointRestoreError");
            if (driftErr._tag === "CheckpointRestoreError") {
              assert.isFalse(driftErr.workspaceUnchanged);
            }
            assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-attempts/"), 1);
            assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), 1);
          }
        }).pipe(
          Effect.ensuring(
            Effect.all([
              fileSystem.chmod(path.join(repoA, "readonly-dir"), 0o755).pipe(Effect.ignore),
              fileSystem.chmod(path.join(repoA, "private"), 0o755).pipe(Effect.ignore),
              fileSystem.remove(repoBLock, { force: true }).pipe(Effect.ignore),
            ]),
          ),
        );
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "fails closed before mutating when an uncommitted nested repository overlaps a target checkpoint path",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const initRepo = Effect.fn("initNestedBoundaryRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "base\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const repoA = yield* initRepo("t3-nested-overlap-a-");
      const repoB = yield* initRepo("t3-nested-overlap-b-");
      const nestedDir = path.join(repoA, "nested");
      yield* fileSystem.makeDirectory(nestedDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(nestedDir, "work.txt"), "target-version\n");
      yield* git(repoA, ["add", "nested/work.txt"]);
      yield* git(repoA, ["commit", "-m", "add nested/work.txt"]);

      const listRefs = (cwd: string, needle: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) => result.stdout.split("\n").filter((line) => line.includes(needle))),
        );

      const layerService = makeRealCheckpointServiceLayer(
        Layer.succeed(VcsProcess.VcsProcess, realVcsProcess),
        repoA,
        "t3-nested-overlap-svc-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:nested-a"),
          threadId: ThreadId.make("thread:nested"),
          runId: RunId.make("run:nested:1"),
          nodeId: NodeId.make("node:nested:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:nested"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:nested-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/nested-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/nested-b/0");
        yield* store.captureCheckpoint({ cwd: repoA, checkpointRef: targetRefA });
        yield* store.captureCheckpoint({ cwd: repoB, checkpointRef: targetRefB });

        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:nested-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:nested-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        // Remove `nested/work.txt` in a later commit so `nested/` becomes a separate uncommitted nested repo.
        yield* git(repoA, ["rm", "-r", "nested"]);
        yield* fileSystem.writeFileString(path.join(repoA, "tracked.txt"), "evolved\n");
        yield* git(repoA, ["add", "tracked.txt"]);
        yield* git(repoA, ["commit", "-m", "remove nested"]);

        const restoreTargets = [
          { scope: scopeA, checkpoint: checkpointA },
          { scope: scopeB, checkpoint: checkpointB },
        ];
        const scopes = [scopeA, scopeB];
        const repoBLock = path.join(repoB, ".git", "index.lock");

        yield* Effect.gen(function* () {
          yield* fileSystem.writeFileString(repoBLock, "");

          // Case 1: Prepare BEFORE `nested/` becomes an uncommitted nested repo, then create
          // the nested repo with unsaved work before `restore` runs (simulating drift during rewind).
          const preparedBeforeNested = yield* checkpoints.prepareRestore({
            targets: restoreTargets,
            scopes,
          });
          yield* fileSystem.makeDirectory(nestedDir, { recursive: true });
          yield* git(nestedDir, ["init", "-b", "main"]);
          yield* fileSystem.writeFileString(
            path.join(nestedDir, "work.txt"),
            "unsaved-nested-work\n",
          );
          yield* fileSystem.writeFileString(
            path.join(nestedDir, "extra.txt"),
            "unsaved-nested-extra\n",
          );

          const postPrepareErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes, prepared: preparedBeforeNested })
            .pipe(Effect.flip);
          assert.equal(postPrepareErr._tag, "CheckpointRestoreError");
          if (postPrepareErr._tag === "CheckpointRestoreError") {
            assert.isTrue(postPrepareErr.workspaceUnchanged);
          }
          assert.equal(
            yield* fileSystem.readFileString(path.join(nestedDir, "work.txt")),
            "unsaved-nested-work\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(nestedDir, "extra.txt")),
            "unsaved-nested-extra\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(repoA, "tracked.txt")),
            "evolved\n",
          );
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-"), []);
          assert.deepEqual(yield* listRefs(repoB, "/pre-rewind-"), []);

          // Case 2: `prepareRestore` itself fails closed before mutating anything or creating refs.
          const prepareErr = yield* checkpoints
            .prepareRestore({ targets: restoreTargets, scopes })
            .pipe(Effect.flip);
          assert.equal(prepareErr._tag, "CheckpointRestoreError");
          if (prepareErr._tag === "CheckpointRestoreError") {
            assert.isTrue(prepareErr.workspaceUnchanged);
          }
          assert.equal(
            yield* fileSystem.readFileString(path.join(nestedDir, "work.txt")),
            "unsaved-nested-work\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(nestedDir, "extra.txt")),
            "unsaved-nested-extra\n",
          );
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-"), []);
          assert.deepEqual(yield* listRefs(repoB, "/pre-rewind-"), []);

          // Case 3: Direct `restore` fails closed before mutating any repository.
          const directErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes })
            .pipe(Effect.flip);
          assert.equal(directErr._tag, "CheckpointRestoreError");
          if (directErr._tag === "CheckpointRestoreError") {
            assert.isTrue(directErr.workspaceUnchanged);
          }
          assert.equal(
            yield* fileSystem.readFileString(path.join(nestedDir, "work.txt")),
            "unsaved-nested-work\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(nestedDir, "extra.txt")),
            "unsaved-nested-extra\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(repoA, "tracked.txt")),
            "evolved\n",
          );
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-"), []);
          assert.deepEqual(yield* listRefs(repoB, "/pre-rewind-"), []);
        }).pipe(Effect.ensuring(fileSystem.remove(repoBLock, { force: true }).pipe(Effect.ignore)));
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "removes target-only files inside ignored directories on compensation and detects ignored-directory drift after prepareRestore",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const initRepo = Effect.fn("initIgnoredDirRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored-dir/\n");
        yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "base\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const repoA = yield* initRepo("t3-ign-dir-a-");
      const repoB = yield* initRepo("t3-ign-dir-b-");
      const ignoredDir = path.join(repoA, "ignored-dir");
      yield* fileSystem.makeDirectory(ignoredDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(ignoredDir, "target-only.txt"),
        "target-only-content\n",
      );
      yield* git(repoA, ["add", "-f", "ignored-dir/target-only.txt"]);
      yield* git(repoA, ["commit", "-m", "force-add file inside ignored-dir"]);

      const listRefs = (cwd: string, needle: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) => result.stdout.split("\n").filter((line) => line.includes(needle))),
        );

      let injectStrayInIgnoredDir = false;
      let compensationRestoreSeen = false;
      const customVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.gen(function* () {
            if (
              injectStrayInIgnoredDir &&
              input.cwd === repoA &&
              input.args.includes("restore") &&
              input.args.some((arg) => arg.includes("core.autocrlf=false"))
            ) {
              compensationRestoreSeen = true;
            }
            if (
              injectStrayInIgnoredDir &&
              compensationRestoreSeen &&
              input.cwd === repoA &&
              input.args.includes("ls-files") &&
              input.args.includes("--others") &&
              input.args.includes("--exclude-standard")
            ) {
              yield* fileSystem
                .writeFileString(path.join(ignoredDir, "stray-left-behind.txt"), "stray\n")
                .pipe(Effect.ignore);
            }
            return yield* realVcsProcess.run(input);
          }),
      });

      const layerService = makeRealCheckpointServiceLayer(
        customVcsProcess,
        repoA,
        "t3-ign-dir-svc-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:ign-dir-a"),
          threadId: ThreadId.make("thread:ign-dir"),
          runId: RunId.make("run:ign-dir:1"),
          nodeId: NodeId.make("node:ign-dir:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:ign-dir"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const scopeB: OrchestrationV2CheckpointScope = {
          ...scopeA,
          id: CheckpointScopeId.make("checkpoint-scope:ign-dir-b"),
          kind: "manual",
          cwd: repoB,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/ign-dir-a/0");
        const targetRefB = CheckpointRef.make("refs/t3/checkpoints/ign-dir-b/0");
        yield* store.captureCheckpoint({ cwd: repoA, checkpointRef: targetRefA });
        yield* store.captureCheckpoint({ cwd: repoB, checkpointRef: targetRefB });

        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:ign-dir-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };
        const checkpointB: OrchestrationV2Checkpoint = {
          ...checkpointA,
          id: CheckpointId.make("checkpoint:ign-dir-b:0"),
          scopeId: scopeB.id,
          ref: targetRefB,
        };

        // Remove `ignored-dir/target-only.txt` from later commits and place a pre-existing ignored file beside it.
        yield* git(repoA, ["rm", "ignored-dir/target-only.txt"]);
        yield* fileSystem.writeFileString(path.join(repoA, "tracked.txt"), "evolved\n");
        yield* git(repoA, ["add", "tracked.txt"]);
        yield* git(repoA, ["commit", "-m", "remove target-only file"]);
        yield* fileSystem.makeDirectory(ignoredDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(ignoredDir, "keep.txt"), "keep-ignored\n");

        const restoreTargets = [
          { scope: scopeA, checkpoint: checkpointA },
          { scope: scopeB, checkpoint: checkpointB },
        ];
        const scopes = [scopeA, scopeB];
        const repoBLock = path.join(repoB, ".git", "index.lock");

        yield* Effect.gen(function* () {
          yield* fileSystem.writeFileString(repoBLock, "");

          // 1. Target-only file inside already-ignored directory alongside pre-existing ignored file:
          //    compensation MUST remove `ignored-dir/target-only.txt` and preserve `ignored-dir/keep.txt`.
          const prepared = yield* checkpoints.prepareRestore({ targets: restoreTargets, scopes });
          const compErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes, prepared })
            .pipe(Effect.flip);
          assert.equal(compErr._tag, "CheckpointRestoreError");
          if (compErr._tag === "CheckpointRestoreError") {
            assert.isTrue(compErr.workspaceUnchanged);
          }
          assert.isFalse(yield* fileSystem.exists(path.join(ignoredDir, "target-only.txt")));
          assert.equal(
            yield* fileSystem.readFileString(path.join(ignoredDir, "keep.txt")),
            "keep-ignored\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(repoA, "tracked.txt")),
            "evolved\n",
          );
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-"), []);

          // 2. Adding a file inside an already-ignored directory between `prepareRestore` and `restore`
          //    MUST fail freshness verification (`isPreparedStateFresh`) and trigger recapture so the
          //    new ignored file survives compensation.
          const preparedBeforeDrift = yield* checkpoints.prepareRestore({
            targets: restoreTargets,
            scopes,
          });
          const addedInIgnoredDir = path.join(ignoredDir, "added-during-rewind.txt");
          yield* fileSystem.writeFileString(addedInIgnoredDir, "must-survive-ignored\n");
          const driftRestoreErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes, prepared: preparedBeforeDrift })
            .pipe(Effect.flip);
          assert.equal(driftRestoreErr._tag, "CheckpointRestoreError");
          if (driftRestoreErr._tag === "CheckpointRestoreError") {
            assert.isTrue(driftRestoreErr.workspaceUnchanged);
          }
          assert.equal(
            yield* fileSystem.readFileString(addedInIgnoredDir),
            "must-survive-ignored\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(ignoredDir, "keep.txt")),
            "keep-ignored\n",
          );
          assert.isFalse(yield* fileSystem.exists(path.join(ignoredDir, "target-only.txt")));
          assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-"), []);
          yield* fileSystem.remove(addedInIgnoredDir);

          // 3. If a stray file remains inside an already-ignored directory right before fidelity
          //    verification, compensation MUST report `workspaceUnchanged: false` and retain recovery refs.
          injectStrayInIgnoredDir = true;
          compensationRestoreSeen = false;
          const strayErr = yield* checkpoints
            .restore({ targets: restoreTargets, scopes })
            .pipe(Effect.flip);
          injectStrayInIgnoredDir = false;
          assert.isTrue(compensationRestoreSeen);
          assert.equal(strayErr._tag, "CheckpointRestoreError");
          if (strayErr._tag === "CheckpointRestoreError") {
            assert.isFalse(strayErr.workspaceUnchanged);
          }
          assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-attempts/"), 1);
          assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), 1);
          yield* fileSystem.remove(path.join(ignoredDir, "stray-left-behind.txt"), { force: true });
        }).pipe(Effect.ensuring(fileSystem.remove(repoBLock, { force: true }).pipe(Effect.ignore)));
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "cleans up prepared submodule recovery refs even if the submodule is deinitialized before cleanup",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const initRepo = Effect.fn("initDeinitSubRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "base\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });

      const subSrc = yield* initRepo("t3-deinit-sub-src-");
      const repoA = yield* initRepo("t3-deinit-repo-a-");
      yield* git(repoA, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repoA, ["commit", "-m", "add submodule"]);
      const subCwd = path.join(repoA, "sub");

      const listRefs = (cwd: string, needle: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) => result.stdout.split("\n").filter((line) => line.includes(needle))),
        );

      const layerService = makeRealCheckpointServiceLayer(
        Layer.succeed(VcsProcess.VcsProcess, realVcsProcess),
        repoA,
        "t3-deinit-sub-svc-",
      );

      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
        const scopeA: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:deinit-sub-a"),
          threadId: ThreadId.make("thread:deinit-sub"),
          runId: RunId.make("run:deinit-sub:1"),
          nodeId: NodeId.make("node:deinit-sub:1"),
          parentScopeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:deinit-sub"),
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: repoA,
          createdAt: now,
        };
        const targetRefA = CheckpointRef.make("refs/t3/checkpoints/deinit-sub-a/0");
        yield* store.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        const checkpointA: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint:deinit-sub-a:0"),
          threadId: scopeA.threadId,
          scopeId: scopeA.id,
          runId: null,
          nodeId: scopeA.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: targetRefA,
          status: "ready",
          files: [],
          capturedAt: now,
        };

        const prepared = yield* checkpoints.prepareRestore({
          targets: [{ scope: scopeA, checkpoint: checkpointA }],
          scopes: [scopeA],
        });
        assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-attempts/"), 1);
        assert.lengthOf(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), 1);
        assert.lengthOf(yield* listRefs(subCwd, "/pre-rewind-attempts/"), 1);
        assert.lengthOf(yield* listRefs(subCwd, "/pre-rewind-index-attempts/"), 1);

        // Deinitialize the submodule so its worktree and `.git` file are gone before cleanup runs.
        yield* git(repoA, ["submodule", "deinit", "-f", "sub"]);
        assert.isFalse(yield* fileSystem.exists(path.join(subCwd, ".git")));

        yield* prepared.cleanup;

        // Reinitialize the submodule and confirm neither recovery ref remained in `.git/modules/sub`.
        yield* git(repoA, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "update",
          "--init",
          "sub",
        ]);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(repoA, "/pre-rewind-index-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-attempts/"), []);
        assert.deepEqual(yield* listRefs(subCwd, "/pre-rewind-index-attempts/"), []);
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);
