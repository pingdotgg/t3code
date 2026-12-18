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
  {
    label: "a copy in a shared checkout",
    source: 2,
    copy: true,
    shared: true,
    calls: ["copy", "snapshot"],
  },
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
        .captureBaseline({
          scope,
          ordinalWithinScope: 4,
          sourceOrdinalWithinScope: row.source,
          ...(row.shared
            ? { thread: { projectId: ProjectId.make("project:queue-gap"), worktreePath: null } }
            : {}),
        })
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
it.effect(
  "reuses a dirty repository ref across untouched turns and copies lazily when changed",
  () =>
    Effect.gen(function* () {
      const repository = makeCheckpointScope(
        ThreadId.make("thread:dirty-reuse"),
        CheckpointScopeId.make("scope:dirty-reuse:repo"),
        NOW,
        {
          kind: "manual",
          cwd: "/workspace/repo",
          label: "repo",
          repositoryPath: "/workspace/repo",
        },
      );
      const untouched = yield* Ref.make(true);
      const existingRefs = yield* Ref.make(new Set<string>(["/0"]));
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const ordinal = (checkpointRef: string) =>
        checkpointRef.slice(checkpointRef.lastIndexOf("/"));
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              resolveCleanHead: () => Effect.succeed(null),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(existingRefs).pipe(Effect.map((refs) => refs.has(ordinal(checkpointRef)))),
              isCheckpointRefUnchanged: ({ checkpointRef, excludePaths }) =>
                record(`check ${ordinal(checkpointRef)} without ${excludePaths?.join()}`).pipe(
                  Effect.andThen(Ref.get(untouched)),
                ),
              copyCheckpointRef: ({ fromCheckpointRef, toCheckpointRef }) =>
                record(
                  `materialize ${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)}`,
                ).pipe(
                  Effect.andThen(
                    Ref.update(
                      existingRefs,
                      (refs) => new Set([...refs, ordinal(toCheckpointRef)]),
                    ),
                  ),
                  Effect.as(true),
                ),
              captureCheckpoint: ({ checkpointRef }) =>
                record(`snapshot ${ordinal(checkpointRef)}`).pipe(
                  Effect.andThen(
                    Ref.update(existingRefs, (refs) => new Set([...refs, ordinal(checkpointRef)])),
                  ),
                  Effect.as(null),
                ),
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
        assert.isTrue(Option.isNone(yield* captureTurn(2)));
        assert.deepEqual(yield* Ref.get(calls), [
          "check /0 without nested",
          "check /0 without nested",
        ]);

        // Retrying an untouched turn keeps the /0 pointer instead of looking for a missing /1 ref.
        assert.isTrue(Option.isNone(yield* captureTurn(2)));
        assert.deepEqual(yield* Ref.get(calls), [
          "check /0 without nested",
          "check /0 without nested",
          "check /0 without nested",
        ]);

        // Once turn 3 modifies the folder, the baseline /2 is lazily copied from /0 before snapshotting /3.
        yield* Ref.set(untouched, false);
        yield* captureTurn(3);
        assert.deepEqual((yield* Ref.get(calls)).slice(3), [
          "check /0 without nested",
          "materialize /0 to /2",
          "snapshot /3",
        ]);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("records an error checkpoint when lazy dirty baseline materialization fails", () =>
  Effect.gen(function* () {
    const repository = makeCheckpointScope(
      ThreadId.make("thread:dirty-copy-fail"),
      CheckpointScopeId.make("scope:dirty-copy-fail:repo"),
      NOW,
      {
        kind: "manual",
        cwd: "/workspace/repo",
        label: "repo",
        repositoryPath: "/workspace/repo",
      },
    );
    const untouched = yield* Ref.make(true);
    const existingRefs = yield* Ref.make(new Set<string>(["/0"]));
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Effect.succeed(null),
            hasCheckpointRef: ({ checkpointRef }) =>
              Ref.get(existingRefs).pipe(Effect.map((refs) => refs.has(ordinal(checkpointRef)))),
            isCheckpointRefUnchanged: () => Ref.get(untouched),
            copyCheckpointRef: () => Effect.succeed(false),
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
        });

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      yield* Ref.set(untouched, false);
      const result = yield* captureTurn(2);
      assert.isTrue(Option.isSome(result));
      if (Option.isSome(result)) {
        assert.equal(result.value.checkpoint.status, "error");
      }
    }).pipe(Effect.provide(layerTest));
  }),
);

// A retry after the events failed to persist must not read the end of the turn as its start.
it.effect("a retried capture still summarizes a turn that committed its work", () =>
  Effect.gen(function* () {
    const repository = makeCheckpointScope(
      ThreadId.make("thread:commit-retry"),
      CheckpointScopeId.make("scope:commit-retry:repo"),
      NOW,
      {
        kind: "manual",
        cwd: "/workspace/repo",
        label: "repo",
        repositoryPath: "/workspace/repo",
      },
    );
    const head = yield* Ref.make("a");
    const refs = yield* Ref.make(new Set<string>());
    const addRef = (checkpointRef: string) =>
      Ref.update(refs, (current) => new Set([...current, checkpointRef]));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Ref.get(head),
            hasCheckpointRef: ({ checkpointRef }) =>
              Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
            captureHeadCheckpoint: ({ checkpointRef }) => addRef(checkpointRef),
            diffCheckpoints: () => Effect.succeed("1\t0\tfile.ts\0"),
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
        });
      const files = (
        captured: Option.Option<{
          readonly checkpoint: { readonly files: ReadonlyArray<{ readonly path: string }> };
        }>,
      ) => Option.map(captured, ({ checkpoint }) => checkpoint.files.map((file) => file.path));

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      yield* Ref.set(head, "b");
      assert.deepEqual(files(yield* captureTurn(2)), Option.some(["file.ts"]));
      assert.deepEqual(files(yield* captureTurn(2)), Option.some(["file.ts"]));
    }).pipe(Effect.provide(layerTest));
  }),
);

// A pending capture is replayed by a fresh process, without the turn-start baseline.
it.effect("a replayed capture finds the snapshot untouched turns kept", () =>
  Effect.gen(function* () {
    const repository = makeCheckpointScope(
      ThreadId.make("thread:dirty-replay"),
      CheckpointScopeId.make("scope:dirty-replay:repo"),
      NOW,
      {
        kind: "manual",
        cwd: "/workspace/repo",
        label: "repo",
        repositoryPath: "/workspace/repo",
      },
    );
    const head = yield* Ref.make<string | null>(null);
    const untouched = yield* Ref.make(true);
    const refs = yield* Ref.make(new Set<string>(["/0"]));
    const copies = yield* Ref.make<ReadonlyArray<string>>([]);
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const addRef = (checkpointRef: string) =>
      Ref.update(refs, (current) => new Set([...current, ordinal(checkpointRef)]));
    const makeService = () =>
      CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              resolveCleanHead: () => Ref.get(head),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(ordinal(checkpointRef)))),
              isCheckpointRefUnchanged: () => Ref.get(untouched),
              copyCheckpointRef: ({ fromCheckpointRef, toCheckpointRef }) =>
                Ref.update(copies, (current) => [
                  ...current,
                  `${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)}`,
                ]).pipe(Effect.andThen(addRef(toCheckpointRef)), Effect.as(true)),
              captureHeadCheckpoint: ({ checkpointRef }) => addRef(checkpointRef),
              diffCheckpoints: () => Effect.succeed("1\t0\tfile.ts\0"),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
    const captureTurn = (ordinalWithinScope: number) =>
      CheckpointService.CheckpointServiceV2.pipe(
        Effect.flatMap((checkpoints) =>
          checkpoints.captureRepository({
            scope: repository,
            runId: repository.runId!,
            nodeId: repository.nodeId!,
            ordinalWithinScope,
            capturedAt: repository.createdAt,
            baselineCapturedAt: repository.createdAt,
            baselineRecorded: true,
          }),
        ),
      );

    yield* Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      assert.isTrue(Option.isNone(yield* captureTurn(2)));
    }).pipe(Effect.provide(makeService()));
    assert.deepEqual([...(yield* Ref.get(refs))], ["/0"]);

    // Turn 3 commits everything; its capture runs again in a new process.
    yield* Ref.set(untouched, false);
    yield* Ref.set(head, "b");
    const replayed = yield* captureTurn(3).pipe(Effect.provide(makeService()));
    assert.deepEqual(yield* Ref.get(copies), ["/0 to /2"]);
    assert.deepEqual(
      Option.map(replayed, ({ checkpoint }) => checkpoint.files.map((file) => file.path)),
      Option.some(["file.ts"]),
    );
  }),
);
