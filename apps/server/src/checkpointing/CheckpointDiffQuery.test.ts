import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2Run,
  ProviderThreadId,
  RunId,
  ThreadId,
  WorkspaceRevisionId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
} from "../../testkit/CheckpointFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { CheckpointRefUnavailableError, CheckpointTurnRangeUnavailableError } from "./Errors.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T12:00:00.000Z");
const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");

interface SeedCheckpointThreadInput {
  readonly threadId?: ThreadId;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly scopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}

const seedCheckpointThread = (input: SeedCheckpointThreadInput) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tid = input.threadId ?? threadId;
    yield* projections.apply(threadCreatedEvent(`seed:${tid}:thread`, makeThread(tid, NOW)));
    for (const [index, run] of input.runs.entries()) {
      yield* projections.apply(runEvent(`seed:${tid}:run:${index}`, "run.updated", run));
    }
    for (const [index, scope] of input.scopes.entries()) {
      yield* projections.apply(checkpointScopeCreatedEvent(`seed:${tid}:scope:${index}`, scope));
    }
    for (const [index, checkpoint] of input.checkpoints.entries()) {
      yield* projections.apply(
        checkpointCapturedEvent(`seed:${tid}:checkpoint:${index}`, checkpoint),
      );
    }
  });

function layerProjectionRuntime() {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-diff-query" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  return Layer.mergeAll(
    databaseLayer,
    runtimeLayer,
    IdAllocator.layer,
    ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtimeLayer, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
      Layer.provide(databaseLayer),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
}

function queryLayer(input: {
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  const baseLayer = layerProjectionRuntime();
  return Layer.merge(
    baseLayer,
    CheckpointDiffQuery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          baseLayer,
          checkpointStoreTestLayer({
            diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
            listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
          }),
        ),
      ),
    ),
  );
}

function defaultSeed(): SeedCheckpointThreadInput {
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: firstRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 1, NOW, {
        runId: secondRunId,
        appRunOrdinal: 2,
        ref: secondRef,
      }),
    ],
  };
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      runs: seed.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(queryLayer({})));
});

function makeStoppedRunSeed(stoppedRunCheckpoint: boolean): SeedCheckpointThreadInput {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (ordinalWithinScope: number, runId: RunId | null) =>
    makeCheckpoint(threadId, firstScopeId, ordinalWithinScope, NOW, {
      runId,
      appRunOrdinal: runId === null ? null : ordinalWithinScope,
      ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
    });
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "interrupted" }),
      makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId, kind: "tool" }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 2, NOW, {
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      }),
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  };
}

it.effect.each([false, true])(
  "diffs a stopped run and the turn after it from their checkpoints (stopped run captured: %s)",
  (stoppedRunCheckpoint) => {
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const layer = queryLayer({
      diffCheckpoints: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return "diff --git a/file b/file";
        }),
    });

    return Effect.gen(function* () {
      yield* seedCheckpointThread(makeStoppedRunSeed(stoppedRunCheckpoint));
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        calls.map((input) => ({
          from: input.fromCheckpointRef,
          to: input.toCheckpointRef,
        })),
        [
          { from: "refs/t3/test/ordinal/2", to: "refs/t3/test/ordinal/3" },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/3" },
          {
            from: yield* checkpointRefForScopeOrdinal({
              scopeId: firstScopeId,
              ordinalWithinScope: 0,
            }),
            to: "refs/t3/test/ordinal/3",
          },
        ],
      );
      const stoppedTurn = query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      if (stoppedRunCheckpoint) {
        // The stopped run's own checkpoint makes it a turn with a diff.
        yield* stoppedTurn;
        const stoppedInput = calls.at(-1)!;
        assert.deepEqual(
          { from: stoppedInput.fromCheckpointRef, to: stoppedInput.toCheckpointRef },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/2" },
        );
        return;
      }
      const stoppedTurnError = yield* stoppedTurn.pipe(Effect.flip);
      assert.instanceOf(stoppedTurnError, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: stoppedTurnError.checkpoint, turnCount: stoppedTurnError.turnCount },
        { checkpoint: "to", turnCount: 2 },
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("shares the turn and full-thread diff budget across real Git batches", () => {
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const layerStore = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(layerVcsProcess))),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const layerTest = Layer.mergeAll(layerProjectionRuntime(), layerStore, layerVcsProcess);

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-aggregate-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const aggThreadId = ThreadId.make("thread:aggregate-runtime");
    const runId = RunId.make("run:aggregate-runtime");
    const scopeId = CheckpointScopeId.make("scope:aggregate-runtime");
    const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/aggregate-after");
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    // The old commit models files imported by a pull after the baseline was captured.
    yield* fs.writeFileString(path.join(cwd, "upstream.ts"), "imported\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    const ownPaths = Array.from({ length: 1_600 }, (_, index) => `src/module-${index}/file.ts`);
    yield* Effect.forEach(
      ownPaths,
      (file) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), `${"x".repeat(12_000)}\n`);
        }),
      { concurrency: 16, discard: true },
    );
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    yield* seedCheckpointThread({
      threadId: aggThreadId,
      runs: [makeRun(aggThreadId, runId, NOW, { ordinal: 1, status: "completed" })],
      scopes: [makeCheckpointScope(aggThreadId, scopeId, NOW, { runId, cwd })],
      checkpoints: [
        makeCheckpoint(aggThreadId, scopeId, 1, NOW, {
          runId,
          appRunOrdinal: 1,
          ref: toCheckpointRef,
        }),
      ],
    });

    const patchSizes: number[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provideService(CheckpointStore.CheckpointStore, {
        ...store,
        diffCheckpoints: (input) =>
          store.diffCheckpoints(input).pipe(
            Effect.tap((patch) =>
              Effect.sync(() => {
                if (input.format !== "numstat") {
                  patchSizes.push(Buffer.byteLength(patch));
                }
              }),
            ),
          ),
      }),
    );
    const turn = yield* query.getTurnDiff({
      threadId: aggThreadId,
      fromTurnCount: 0,
      toTurnCount: 1,
    });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId: aggThreadId, toTurnCount: 1 });
    assert.isTrue(fullThread.diff === turn.diff);
    assert.isAtMost(Buffer.byteLength(turn.diff), 10_000_000);
    assert.isTrue(turn.diff.endsWith("\n\n[truncated]"));
    assert.include(turn.diff, "src/module-0/file.ts");
    assert.notInclude(turn.diff, "upstream.ts");
    assert.lengthOf(turnPatchSizes, 2);
    assert.deepEqual(patchSizes, turnPatchSizes);
    assert.isBelow(turnPatchSizes[0]!, 10_000_000);
    assert.strictEqual(
      turnPatchSizes.reduce((sum, size) => sum + size, 0),
      10_000_001,
    );
  }).pipe(Effect.provide(layerTest));
});

it.effect("truncates a storage-cut UTF-8 character without replacement text", () => {
  const prefix = "x".repeat(9_999_985);
  const seed = defaultSeed();
  const layer = queryLayer({
    diffCheckpoints: (input) =>
      Effect.succeed(
        Buffer.from(`${prefix}😀${"x".repeat(9)}😀tail`)
          .subarray(0, input.maxOutputBytes)
          .toString("utf8"),
      ),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      checkpoints: [makeCheckpoint(threadId, firstScopeId, 0, NOW), ...seed.checkpoints],
    });
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.isAtMost(Buffer.byteLength(result.diff), 10_000_000);
    assert.isTrue(result.diff === `${prefix}\n\n[truncated]`);
    // A thread without tracked repositories keeps the payload it always had.
    assert.notProperty(result, "repositories");
  }).pipe(Effect.provide(layer));
});

it.effect("preserves an exact-fit filtered patch across batches without a marker", () => {
  const ownPaths = Array.from({ length: 1_000 }, (_, index) => `src/module-${index}/file.ts`);
  const patches = ["é".repeat(3_000_000), "x".repeat(4_000_000)];
  let patchReads = 0;
  const seed = defaultSeed();
  const layer = queryLayer({
    authoredPaths: new Set(ownPaths),
    diffCheckpoints: (input) =>
      Effect.sync(() =>
        input.format === "numstat"
          ? [...ownPaths, "upstream.ts"].map((path) => `1\t0\t${path}\0`).join("")
          : patches[patchReads++]!,
      ),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      checkpoints: [makeCheckpoint(threadId, firstScopeId, 0, NOW), ...seed.checkpoints],
    });
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.isTrue(result.diff === patches.join(""));
    assert.strictEqual(patchReads, 2);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "keeps same-name files in different repositories on their own checkpoint refs and rejects an unspecified revision",
  () => {
    const workspace = workspaceFixture();
    const seed = defaultSeed();
    const calls: Array<{ cwd: string; fromCheckpointRef: string; toCheckpointRef: string }> = [];
    const layer = queryLayer({
      diffCheckpoints: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return `diff --git a/src/index.ts b/src/index.ts\n+${input.cwd}`;
        }),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointThread({
        ...seed,
        scopes: seed.scopes.map((scope) => ({ ...scope, workspace })),
        checkpoints: [
          makeCheckpoint(threadId, firstScopeId, 0, NOW, {
            resources: workspace.resources.map((resource) => ({
              resourceId: resource.id,
              scopeId: CheckpointScopeId.make(`${firstScopeId}:resource:${resource.id}`),
              checkpointId: CheckpointId.make(`${firstScopeId}:baseline:${resource.id}`),
              ref: CheckpointRef.make(`refs/t3/${resource.name}/baseline`),
              status: "ready" as const,
              files: [],
            })),
          }),
          ...seed.checkpoints.map((checkpoint) => ({
            ...checkpoint,
            resources: workspace.resources.map((resource) => ({
              resourceId: resource.id,
              scopeId: CheckpointScopeId.make(`${checkpoint.scopeId}:resource:${resource.id}`),
              checkpointId: CheckpointId.make(`${checkpoint.scopeId}:${resource.id}`),
              ref: CheckpointRef.make(`refs/t3/${resource.name}/second`),
              status: "ready" as const,
              files: [],
            })),
          })),
        ],
      });
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      for (const resource of workspace.resources) {
        const result = yield* query.getTurnDiff({
          threadId,
          fromTurnCount: 0,
          toTurnCount: 2,
          repositoryTarget: {
            threadId,
            workspaceRevisionId: workspace.id,
            resourceId: resource.id,
          },
        });
        assert.include(result.diff, resource.checkoutRoot);
        assert.equal(calls.at(-1)!.toCheckpointRef, `refs/t3/${resource.name}/second`);
      }
      assert.notEqual(calls[0]!.fromCheckpointRef, calls[1]!.fromCheckpointRef);
      yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 }).pipe(Effect.flip);
      yield* query
        .getTurnDiff({
          threadId,
          fromTurnCount: 0,
          toTurnCount: 2,
          repositoryTarget: {
            threadId,
            workspaceRevisionId: WorkspaceRevisionId.make("stale"),
            resourceId: workspace.resources[0]!.id,
          },
        })
        .pipe(Effect.flip);
      assert.lengthOf(calls, 2);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const seed = defaultSeed();
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const repository = (
    name: string,
    cwd: string,
    entries: ReadonlyArray<readonly [ordinal: number, runId: RunId | null]>,
  ) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: entries.map(([ordinalWithinScope, runId]) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  };
  const sibling = repository("shared", "/work/shared", [
    [1, null],
    [2, secondRunId],
  ]);
  // Changed in turns 1 and 3; ordinal 2 is turn 3's baseline and must not extend earlier ranges.
  const earlier = repository("earlier", "/work/earlier", [
    [0, null],
    [1, firstRunId],
    [2, null],
    [3, thirdRunId],
  ]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [[2, secondRunId]]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [
    [2, null],
    [3, thirdRunId],
  ]);
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
  const layer = queryLayer({
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return input.format === "numstat"
          ? "1\t0\tfile.ts\0"
          : `patch of ${input.cwd} (${input.fromCheckpointRef}..${input.toCheckpointRef})`;
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      runs: [...seed.runs, makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" })],
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        earlier.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...sibling.checkpoints,
        ...earlier.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.deepEqual(result.repositories, [
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "patch of /work/earlier (refs/t3/test/earlier/0..refs/t3/test/earlier/1)",
      },
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    const threadBaseline = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    assert.strictEqual(result.diff, `patch of /work/app (${threadBaseline}..${secondRef})`);
    assert.deepEqual(calls.find((input) => input.cwd === "/work/app")?.excludePaths, [
      "packages/ui",
    ]);
    const turnTwo = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turnTwo.repositories?.map((entry) => entry.name),
      ["shared"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("answers a turn in a folder that is not a repository with an empty patch", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      checkpoints: seed.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(queryLayer({})));
});

it.effect("resolves the thread baseline after a second root run replaces scope ownership", () => {
  const ownerThreadId = ThreadId.make("thread:audit-root-scope");
  const run1 = RunId.make("run:audit-root-scope:1");
  const run2 = RunId.make("run:audit-root-scope:2");
  const node1 = NodeId.make("node:audit-root-scope:1");
  const node2 = NodeId.make("node:audit-root-scope:2");
  const providerThreadId = ProviderThreadId.make("provider-thread:audit-root-scope");
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];

  return Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const scopeId = yield* ids.allocate.checkpointScope({ threadId: ownerThreadId, name: "root" });
    const refs = [
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 }),
    ];
    const cp0 = CheckpointId.make("checkpoint:audit-root-scope:0");
    const cp1 = CheckpointId.make("checkpoint:audit-root-scope:1");
    const cp2 = CheckpointId.make("checkpoint:audit-root-scope:2");

    yield* seedCheckpointThread({
      threadId: ownerThreadId,
      runs: [
        makeRun(ownerThreadId, run1, NOW, {
          ordinal: 1,
          providerThreadId,
          rootNodeId: node1,
          checkpointId: cp1,
        }),
        makeRun(ownerThreadId, run2, NOW, {
          ordinal: 2,
          providerThreadId,
          rootNodeId: node2,
          checkpointId: cp2,
        }),
      ],
      scopes: [
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run1,
          nodeId: node1,
          providerThreadId,
          cwd: "/repo",
        }),
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run2,
          nodeId: node2,
          providerThreadId,
          cwd: "/prepared-repo",
        }),
      ],
      checkpoints: [
        makeCheckpoint(ownerThreadId, scopeId, 0, NOW, { id: cp0, nodeId: node1, ref: refs[0]! }),
        makeCheckpoint(ownerThreadId, scopeId, 1, NOW, {
          id: cp1,
          runId: run1,
          nodeId: node1,
          parentCheckpointId: cp0,
          appRunOrdinal: 1,
          ref: refs[1]!,
        }),
        makeCheckpoint(ownerThreadId, scopeId, 2, NOW, {
          id: cp2,
          runId: run2,
          nodeId: node2,
          parentCheckpointId: cp1,
          appRunOrdinal: 2,
          ref: refs[2]!,
        }),
      ],
    });

    const context = yield* projections.getCheckpointContext(ownerThreadId);
    assert.deepEqual(
      context.checkpoints.map((checkpoint) => checkpoint.appRunOrdinal),
      [null, 1, 2],
    );
    assert.equal(context.checkpointScopes.length, 1);
    assert.equal(context.checkpointScopes[0]?.runId, run2);

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId: ownerThreadId, toTurnCount: 2 });
    assert.equal(result.diff, "two-run diff");
    assert.deepEqual(
      calls.map((input) => ({
        cwd: input.cwd,
        from: input.fromCheckpointRef,
        to: input.toCheckpointRef,
      })),
      [{ cwd: "/prepared-repo", from: refs[0], to: refs[2] }],
    );
  }).pipe(
    Effect.provide(
      queryLayer({
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push(input);
            return "two-run diff";
          }),
      }),
    ),
  );
});
