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
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { workspaceFixture } from "./testkit/workspaceFixtures.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const layerNoTrackedFolders = Layer.merge(
  NodeServices.layer,
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
  }),
);

it.effect("captures distinct repository refs and rejects a partial checkpoint set", () =>
  Effect.gen(function* () {
    const refs = new Map<string, string>();
    const workspace = workspaceFixture();
    const [unchanged, changed] = workspace.resources;
    const freshSnapshots: string[] = [];
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ cwd, checkpointRef }) =>
              Effect.succeed(refs.get(checkpointRef) === cwd),
            copyCheckpointRef: ({ cwd, fromCheckpointRef, toCheckpointRef }) =>
              Effect.sync(() => {
                if (cwd !== unchanged!.checkoutRoot || refs.get(fromCheckpointRef) !== cwd)
                  return false;
                refs.set(toCheckpointRef, cwd);
                return true;
              }),
            captureCheckpoint: ({ cwd, checkpointRef, previousCheckpointRef }) =>
              Effect.sync(() => {
                freshSnapshots.push(cwd);
                refs.set(checkpointRef, cwd);
                return previousCheckpointRef && refs.has(previousCheckpointRef)
                  ? {
                      from: previousCheckpointRef,
                      to: checkpointRef,
                      fromCapturedAt: "2026-01-01T00:00:00.000Z",
                      startHead: "baseline",
                      endHead: "baseline",
                      unchanged: false,
                    }
                  : null;
              }),
            diffCheckpoints: () => Effect.succeed("1\t0\tindex.ts\n"),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("multi"),
        runId: RunId.make("run"),
        rootNodeId: NodeId.make("node"),
        providerThreadId: ProviderThreadId.make("provider"),
        cwd: workspace.resources[0]!.checkoutRoot,
        workspace,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId: scope.nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      assert.equal(checkpoint.workspaceRevisionId, workspace.id);
      assert.equal(new Set(checkpoint.resources?.map((member) => member.ref)).size, 2);
      assert.equal(new Set(checkpoint.resources?.map((member) => member.checkpointId)).size, 2);
      assert.equal(new Set(checkpoint.files.map((file) => file.resourceId)).size, 2);
      freshSnapshots.length = 0;
      yield* checkpoints.captureBaseline({
        scope,
        ordinalWithinScope: 2,
        sourceOrdinalWithinScope: 1,
      });
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope: 2,
        nodeId: scope.nodeId,
        capturedAt: scope.createdAt,
      });
      assert.equal(baseline.status, "ready");
      assert.lengthOf(baseline.resources ?? [], 2);
      assert.deepEqual(freshSnapshots, [changed!.checkoutRoot]);

      const partialCheckpoint = { ...checkpoint, resources: checkpoint.resources!.slice(0, 1) };
      const error = yield* checkpoints
        .restore({
          targets: [{ scope, checkpoint: partialCheckpoint }],
          scopes: [scope],
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "CheckpointRestoreError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("skips capture and restore when the checkout already matches the checkpoint", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(true),
            isCheckpointUnchanged: () => Effect.succeed(true),
            captureCheckpoint: () =>
              Effect.sync(() => {
                calls.push("capture");
                return null;
              }),
            restoreCheckpoint: () =>
              Effect.sync(() => {
                calls.push("restore");
                return true;
              }),
            copyCheckpointRef: () => Effect.succeed(true),
            diffCheckpoints: () => Effect.succeed(""),
            listAuthoredPaths: () => Effect.succeed(null),
            deleteCheckpointRefs: () => Effect.void,
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("unchanged"),
        runId: RunId.make("run:unchanged"),
        rootNodeId: NodeId.make("node:unchanged"),
        providerThreadId: ProviderThreadId.make("provider:unchanged"),
        cwd: "/tmp/t3-unchanged-checkpoint",
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: null,
        nodeId: scope.nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: null,
        capturedAt: scope.createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      calls.length = 0;
      yield* checkpoints.restore({ targets: [{ scope, checkpoint }], scopes: [scope] });
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { elapsed: "10 seconds", expected: "Success", reuse: false },
  { elapsed: "30 seconds", expected: "Failure", reuse: false },
  { elapsed: "10 seconds", expected: "Success", reuse: true },
  { elapsed: "30 seconds", expected: "Failure", reuse: true },
] as const)("bounds required workspace baseline capture with %j", ({ elapsed, expected, reuse }) =>
  Effect.gen(function* () {
    const workspace = workspaceFixture();
    const refs = new Map<string, string>();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const writeBaseline = (cwd: string, checkpointRef: string) =>
      (!reuse && cwd === workspace.resources[0]!.checkoutRoot
        ? Effect.void
        : Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
      ).pipe(Effect.andThen(Effect.sync(() => refs.set(checkpointRef, cwd))));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ cwd, checkpointRef }) =>
              Effect.succeed(refs.get(checkpointRef) === cwd),
            captureCheckpoint: ({ cwd, checkpointRef }) =>
              Effect.sync(() => assert.isFalse(reuse, "a reusable ref should avoid capture")).pipe(
                Effect.andThen(writeBaseline(cwd, checkpointRef)),
                Effect.as(null),
              ),
            copyCheckpointRef: ({ cwd, toCheckpointRef }) =>
              writeBaseline(cwd, toCheckpointRef).pipe(Effect.as(true)),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("multi-slow"),
        runId: RunId.make("run:multi-slow"),
        rootNodeId: NodeId.make("node:multi-slow"),
        providerThreadId: ProviderThreadId.make("provider:multi-slow"),
        cwd: workspace.resources[0]!.checkoutRoot,
        workspace,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const ordinalWithinScope = reuse ? 2 : 0;
      const capture = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope,
          ...(reuse ? { sourceOrdinalWithinScope: 1 } : {}),
        })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(elapsed);
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(capture);
      assert.equal(result._tag, expected);
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope,
        nodeId: scope.nodeId,
        capturedAt: scope.createdAt,
      });
      assert.equal(baseline.status, expected === "Success" ? "ready" : "error");
      assert.equal(refs.size, expected === "Success" ? workspace.resources.length : reuse ? 0 : 1);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("captures workspace baselines concurrently without looking up a new ref twice", () =>
  Effect.gen(function* () {
    const workspace = workspaceFixture();
    const refLookups = new Map<string, number>();
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ cwd }) =>
              Effect.sync(() => {
                refLookups.set(cwd, (refLookups.get(cwd) ?? 0) + 1);
                return false;
              }),
            captureCheckpoint: ({ cwd }) =>
              Queue.offer(started, cwd).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(null),
              ),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const workspaceScope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("multi-concurrent"),
        runId: RunId.make("run:multi-concurrent"),
        rootNodeId: NodeId.make("node:multi-concurrent"),
        providerThreadId: ProviderThreadId.make("provider:multi-concurrent"),
        cwd: workspace.resources[0]!.checkoutRoot,
        workspace,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const fiber = yield* checkpoints
        .captureBaseline({ scope: workspaceScope, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild);
      const roots = workspace.resources.map((resource) => resource.checkoutRoot);
      assert.sameMembers(Array.from(yield* Queue.takeN(started, roots.length)), roots);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(fiber);
      for (const root of roots) assert.equal(refLookups.get(root), 1);
    }).pipe(Effect.provide(layerTest));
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
          Layer.mock(CheckpointStore.CheckpointStore)({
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

it.effect("cleans up an interrupted pre-rewind ref when a concurrent target fails", () =>
  Effect.gen(function* () {
    const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const makeScope = (id: string, cwd: string) =>
      ({
        id: CheckpointScopeId.make(id),
        threadId: ThreadId.make(`thread-${id}`),
        runId: RunId.make(`run-${id}`),
        nodeId: NodeId.make(`node-${id}`),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make(`provider-${id}`),
        kind: "root_run" as const,
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd,
        createdAt,
      }) as OrchestrationV2CheckpointScope;
    const makeCheckpoint = (scope: OrchestrationV2CheckpointScope, suffix: string) => ({
      id: CheckpointId.make(`checkpoint-${suffix}`),
      threadId: scope.threadId,
      scopeId: scope.id,
      runId: null,
      nodeId: scope.nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: null,
      ref: CheckpointRef.make(`refs/t3/${suffix}`),
      status: "ready" as const,
      files: [],
      capturedAt: createdAt,
    });
    const scopeA = makeScope("scope-a", "/tmp/t3-restore-a");
    const scopeB = makeScope("scope-b", "/tmp/t3-restore-b");
    const checkpointA = makeCheckpoint(scopeA, "a");
    const checkpointB = makeCheckpoint(scopeB, "b");
    const aCapturing = yield* Deferred.make<void>();
    const aNeverReleased = yield* Deferred.make<void>();
    const deletedRefs: string[] = [];
    const restoredCwds: string[] = [];
    let aPreRewindRef: string | undefined;
    let bPreRewindRef: string | undefined;
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            isCheckpointUnchanged: () => Effect.succeed(false),
            hasCheckpointRef: ({ checkpointRef }) =>
              Effect.succeed(
                checkpointRef === checkpointA.ref || checkpointRef === checkpointB.ref,
              ),
            captureCheckpoint: ({ cwd, checkpointRef }) =>
              Effect.gen(function* () {
                if (cwd === scopeA.cwd) {
                  aPreRewindRef = checkpointRef;
                  yield* Deferred.succeed(aCapturing, undefined);
                  yield* Deferred.await(aNeverReleased);
                } else {
                  bPreRewindRef = checkpointRef;
                  yield* Deferred.await(aCapturing);
                }
                return null;
              }),
            restoreCheckpoint: ({ cwd, checkpointRef }) =>
              checkpointRef === checkpointB.ref
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: "restore",
                      command: "git restore",
                      cwd,
                      exitCode: 1,
                      detail: "target B restore failed",
                    }),
                  )
                : Effect.sync(() => {
                    restoredCwds.push(cwd);
                    return true;
                  }),
            deleteCheckpointRefs: ({ checkpointRefs }) =>
              Effect.sync(() => {
                deletedRefs.push(...checkpointRefs);
              }),
            copyCheckpointRef: () => Effect.succeed(true),
            diffCheckpoints: () => Effect.succeed(""),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const error = yield* checkpoints
        .restore({
          targets: [
            { scope: scopeA, checkpoint: checkpointA },
            { scope: scopeB, checkpoint: checkpointB },
          ],
          scopes: [scopeA, scopeB],
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "CheckpointRestoreError");
      assert.isDefined(aPreRewindRef);
      assert.isDefined(bPreRewindRef);
      // The interrupted target's freshly created ref is deleted even though it never reached
      // `snapshots`; otherwise the next rewind would treat the folder as already snapshotted.
      assert.include(deletedRefs, aPreRewindRef);
      assert.include(deletedRefs, bPreRewindRef);
      // Target A never mutated its folder, so its pre-rewind snapshot must not be restored.
      assert.notInclude(restoredCwds, scopeA.cwd);
    }).pipe(Effect.provide(layer));
  }),
);
it.effect(
  "stays silent when a tracked repository declines a baseline, but warns on real failures",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:unsupported-repository-baseline"),
        threadId: ThreadId.make("thread:unsupported-repository-baseline"),
        runId: RunId.make("run:unsupported-repository-baseline:1"),
        nodeId: NodeId.make("node:unsupported-repository-baseline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:unsupported-repository-baseline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/root",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const thread = {
        projectId: ProjectId.make("project:unsupported-repository-baseline"),
        worktreePath: null,
      };
      for (const { captureError, expectedWarnings } of [
        {
          captureError: new VcsUnsupportedOperationError({
            operation: "VcsDriverRegistry.resolve",
            kind: "unknown" as const,
            detail: "No supported VCS repository was detected at /repo/tracked.",
          }),
          expectedWarnings: 0,
        },
        {
          captureError: new VcsProcessTimeoutError({
            operation: "test.capture",
            command: "git",
            cwd: "/repo/tracked",
            timeoutMs: 30000,
          }),
          expectedWarnings: 1,
        },
      ]) {
        const warnings: Array<ReadonlyArray<unknown>> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(Array.isArray(message) ? message : [message]);
          }
        });
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              Layer.merge(
                NodeServices.layer,
                Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                  forThread: () =>
                    Effect.succeed({
                      folders: [
                        {
                          path: "/repo/tracked",
                          name: "tracked",
                          isGitRepository: true,
                          repositoryPath: "/repo/tracked",
                        },
                      ],
                      extraRoots: [],
                    }),
                  submodules: () => Effect.succeed([]),
                }),
              ),
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: (cwd) => Effect.succeed(cwd === "/repo/tracked"),
                resolveCleanHead: () => Effect.succeed(null),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0, thread });
          assert.strictEqual(warnings.length, expectedWarnings);
        }).pipe(Effect.provide(layerTest));
      }
    }),
);
