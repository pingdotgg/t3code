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

import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  checkpointStoreTestLayer,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

const scopeFor = (
  name: string,
  cwd: string,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope =>
  makeCheckpointScope(
    ThreadId.make(`thread:${name}`),
    CheckpointScopeId.make(`checkpoint-scope:${name}`),
    NOW,
    {
      runId: RunId.make(`run:${name}:1`),
      nodeId: NodeId.make(`node:${name}:1`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
      cwd,
      ...overrides,
    },
  );

const layerNoTrackedFolders = Layer.merge(NodeServices.layer, workspaceFoldersTestLayer());

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("capture-failure", "/repo/ignored");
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
              checkpointStoreTestLayer({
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

it.effect("a failed background preparation can retry only after a checkpoint succeeds", () =>
  Effect.gen(function* () {
    const cwd = "/repo/slow";
    const timeout = new VcsProcessTimeoutError({
      operation: "test.capture",
      command: "git",
      cwd,
      timeoutMs: 30_000,
    });
    const attempts = yield* Ref.make(0);
    const prepare = Ref.update(attempts, (n) => n + 1).pipe(Effect.andThen(Effect.fail(timeout)));
    let canStage = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            captureCheckpoint: ({ onStagingTimeout }) => {
              if (canStage) return Effect.succeed(null);
              onStagingTimeout?.(prepare);
              return Effect.fail(timeout);
            },
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const rootNodeId = NodeId.make("node:slow");
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("thread:slow"),
        runId: RunId.make("run:slow"),
        rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:slow"),
        cwd,
        createdAt: yield* DateTime.now,
      });
      const capture = (ordinal: number) =>
        checkpoints.capture({
          scope,
          runId: scope.runId,
          nodeId: rootNodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });

      assert.strictEqual((yield* capture(1)).status, "error");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Ref.get(attempts), 1);
      assert.strictEqual((yield* capture(2)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 1);

      canStage = true;
      assert.strictEqual((yield* capture(3)).status, "ready");
      canStage = false;
      assert.strictEqual((yield* capture(4)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 2);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "bounds a slow baseline snapshot but waits for an in-flight capture of the same ref",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("slow-baseline", "/repo/slow");
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const snapshots = yield* Ref.make(0);
      const firstSnapshotStarted = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            checkpointStoreTestLayer({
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
    const scope = scopeFor("queue-gap", "/repo/queue-gap");
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () => record("copy").pipe(Effect.as(row.copy)),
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
      const scope = scopeFor("repositories", "/wrapper");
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
            workspaceFoldersTestLayer({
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
            checkpointStoreTestLayer({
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
    const repository = scopeFor("untouched", "/wrapper/untouched", {
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
    });
    const untouched = yield* Ref.make(true);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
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

it.effect("shares a queued initial baseline only while nothing could have changed the folder", () =>
  Effect.gen(function* () {
    const cwd = "/repo/shared";
    const excludedThread = { projectId: ProjectId.make("project:excluded"), worktreePath: null };
    const refs = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const captures = yield* Ref.make<
      ReadonlyArray<{ readonly ref: string; readonly excludePaths?: ReadonlyArray<string> }>
    >([]);
    const copies = yield* Ref.make<ReadonlyArray<string>>([]);
    const version = yield* Ref.make("v1");
    const restoreGate = yield* Ref.make<{
      readonly entered: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    } | null>(null);
    const captureStarted = yield* Ref.make<Deferred.Deferred<void>>(yield* Deferred.make<void>());
    const releaseCapture = yield* Ref.make<Deferred.Deferred<void>>(yield* Deferred.make<void>());

    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          NodeServices.layer,
          workspaceFoldersTestLayer({
            forThread: ({ projectId }) =>
              Effect.succeed({
                folders:
                  projectId === excludedThread.projectId
                    ? [{ name: "nested", path: `${cwd}/nested`, isGitRepository: true }]
                    : [],
                extraRoots: [],
              }),
            submodules: () => Effect.succeed([]),
          }),
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Effect.succeed("a".repeat(40)),
            hasCheckpointRef: ({ checkpointRef }) =>
              Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
            captureCheckpoint: ({ cwd: captureCwd, checkpointRef, excludePaths }) =>
              Effect.gen(function* () {
                // The rewind's own pre-rewind snapshot of the other folder.
                if (captureCwd !== cwd) return null;
                const started = yield* Ref.get(captureStarted);
                const release = yield* Ref.get(releaseCapture);
                const snapshotVersion = yield* Ref.get(version);
                yield* Ref.update(captures, (current) => [
                  ...current,
                  excludePaths === undefined
                    ? { ref: checkpointRef }
                    : { ref: checkpointRef, excludePaths },
                ]);
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                yield* Ref.update(
                  refs,
                  (current) => new Map([...current, [checkpointRef, snapshotVersion]]),
                );
                return null;
              }),
            restoreCheckpoint: () =>
              Effect.gen(function* () {
                const gate = yield* Ref.get(restoreGate);
                if (gate !== null) {
                  yield* Deferred.succeed(gate.entered, undefined);
                  yield* Deferred.await(gate.release);
                }
                return true;
              }),
            copyCheckpointRef: ({ fromCheckpointRef, toCheckpointRef }) =>
              Effect.gen(function* () {
                yield* Ref.update(copies, (current) => [...current, toCheckpointRef]);
                const source = (yield* Ref.get(refs)).get(fromCheckpointRef);
                if (source === undefined) return false;
                yield* Ref.update(refs, (current) =>
                  current.has(toCheckpointRef)
                    ? current
                    : new Map([...current, [toCheckpointRef, source]]),
                );
                return true;
              }),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const refOf = (scope: OrchestrationV2CheckpointScope) =>
        CheckpointService.checkpointRefForScopeOrdinal({
          scopeId: scope.id,
          ordinalWithinScope: 0,
        });
      const resetGates = Effect.gen(function* () {
        yield* Ref.set(captureStarted, yield* Deferred.make<void>());
        yield* Ref.set(releaseCapture, yield* Deferred.make<void>());
      });

      // 1. Blocked queued callers share one fresh capture; existing ref is not reused;
      //    different exclusions stay separate; mid-capture caller captures edited state.
      const holder = scopeFor("holder", cwd);
      const existing = scopeFor("existing", cwd);
      const sharedA = scopeFor("shared-a", cwd);
      const sharedB = scopeFor("shared-b", cwd);
      const excluded = scopeFor("excluded", cwd);
      const late = scopeFor("late", cwd);
      const [existingRef, sharedARef, sharedBRef, excludedRef, lateRef] = yield* Effect.all([
        refOf(existing),
        refOf(sharedA),
        refOf(sharedB),
        refOf(excluded),
        refOf(late),
      ]);
      yield* Ref.set(refs, new Map([[existingRef, "prior-ref"]]));

      const holderFiber = yield* checkpoints
        .captureBaseline({ scope: holder, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(yield* Ref.get(captureStarted));

      const existingFiber = yield* checkpoints
        .captureBaseline({ scope: existing, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const sharedAFiber = yield* checkpoints
        .captureBaseline({ scope: sharedA, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const sharedBFiber = yield* checkpoints
        .captureBaseline({ scope: sharedB, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const excludedFiber = yield* checkpoints
        .captureBaseline({ scope: excluded, ordinalWithinScope: 0, thread: excludedThread })
        .pipe(Effect.forkChild({ startImmediately: true }));

      const releaseHolder = yield* Ref.get(releaseCapture);
      yield* resetGates;
      yield* Deferred.succeed(releaseHolder, undefined);
      yield* Fiber.join(holderFiber);

      // sharedA is now mid-capture: edit workspace and admit late caller.
      yield* Deferred.await(yield* Ref.get(captureStarted));
      yield* Ref.set(version, "v2");
      const lateFiber = yield* checkpoints
        .captureBaseline({ scope: late, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(yield* Ref.get(releaseCapture), undefined);
      yield* Fiber.joinAll([existingFiber, sharedAFiber, sharedBFiber, excludedFiber, lateFiber]);

      const stored = yield* Ref.get(refs);
      assert.strictEqual(stored.get(existingRef), "prior-ref");
      assert.strictEqual(stored.get(sharedARef), "v1");
      assert.strictEqual(stored.get(sharedBRef), "v1");
      assert.strictEqual(stored.get(lateRef), "v2");
      assert.strictEqual(stored.get(excludedRef), "v2");
      assert.lengthOf(yield* Ref.get(captures), 4);
      assert.deepEqual(yield* Ref.get(copies), [sharedBRef]);

      // 2. A rewind elsewhere (here a nested folder, so under another lock key) overlapping the
      //    leader's capture keeps its snapshot from being handed on.
      yield* resetGates;
      yield* Ref.set(copies, []);
      const restoreEntered = yield* Deferred.make<void>();
      const releaseRestore = yield* Deferred.make<void>();
      yield* Ref.set(restoreGate, { entered: restoreEntered, release: releaseRestore });
      const blocker = scopeFor("parent-blocker", cwd);
      const blockerFiber = yield* checkpoints
        .captureBaseline({ scope: blocker, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(yield* Ref.get(captureStarted));

      const first = scopeFor("parent-first", cwd);
      const second = scopeFor("parent-second", cwd);
      const firstFiber = yield* checkpoints
        .captureBaseline({ scope: first, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const secondFiber = yield* checkpoints
        .captureBaseline({ scope: second, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const releaseBlocker = yield* Ref.get(releaseCapture);
      yield* resetGates;
      yield* Deferred.succeed(releaseBlocker, undefined);
      yield* Fiber.join(blockerFiber);

      yield* Deferred.await(yield* Ref.get(captureStarted));
      const child = scopeFor("child", `${cwd}/sub`);
      const childRef = yield* refOf(child);
      yield* Ref.update(refs, (current) => new Map([...current, [childRef, "child"]]));
      const restoreFiber = yield* checkpoints
        .restore({
          targets: [
            {
              scope: child,
              checkpoint: {
                ordinalWithinScope: 0,
                ref: childRef,
                status: "ready",
              },
            },
          ],
          scopes: [child],
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreEntered);
      yield* Ref.set(version, "v3");
      const releaseFirst = yield* Ref.get(releaseCapture);
      yield* resetGates;
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(firstFiber);
      // The rewind is still running while the second waiter takes the lock.
      yield* Effect.gen(function* () {
        yield* Deferred.await(yield* Ref.get(captureStarted));
        yield* Deferred.succeed(yield* Ref.get(releaseCapture), undefined);
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.join(secondFiber);
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restoreFiber);
      assert.deepEqual(yield* Ref.get(copies), []);
      assert.strictEqual((yield* Ref.get(refs)).get(yield* refOf(second)), "v3");
    }).pipe(Effect.provide(layerTest));
  }),
);
