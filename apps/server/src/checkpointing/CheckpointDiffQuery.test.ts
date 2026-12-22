import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  NodeId,
  OrchestrationGetTurnDiffResult,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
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
const decodeTurnDiffResult = Schema.decodeEffect(OrchestrationGetTurnDiffResult);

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
  readonly hasCheckpointRef?: CheckpointStore.CheckpointStore["Service"]["hasCheckpointRef"];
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
            ...(input.hasCheckpointRef === undefined
              ? {}
              : { hasCheckpointRef: input.hasCheckpointRef }),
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

function makeStoppedRunSeed(
  status: "interrupted" | "failed",
  stoppedRunCheckpoint: boolean,
): SeedCheckpointThreadInput {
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
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status }),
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

it.effect.each([
  { status: "interrupted", stoppedRunCheckpoint: false },
  { status: "interrupted", stoppedRunCheckpoint: true },
  { status: "failed", stoppedRunCheckpoint: true },
] as const)(
  "diffs a run with status $status and the turn after it from their checkpoints (captured: $stoppedRunCheckpoint)",
  ({ status, stoppedRunCheckpoint }) => {
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const layer = queryLayer({
      diffCheckpoints: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return "diff --git a/file b/file";
        }),
    });

    return Effect.gen(function* () {
      yield* seedCheckpointThread(makeStoppedRunSeed(status, stoppedRunCheckpoint));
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
        // The stopped or failed run's own checkpoint makes it a turn with a diff.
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
  const spaced = repository("spaced", "/work/repo ", [
    [0, null],
    [1, firstRunId],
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
        spaced.scope,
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
        ...spaced.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* decodeTurnDiffResult(
      yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 }),
    );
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
      {
        name: "spaced",
        repositoryPath: "/work/repo ",
        relativePath: "../repo ",
        diff: "patch of /work/repo  (refs/t3/test/spaced/0..refs/t3/test/spaced/1)",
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

const OWN_PATCH = "diff --git a/own.ts b/own.ts\n";
const MARKER = "\n\n[truncated]";

it.effect.each([
  {
    name: "the thread patch was cut",
    threadBytes: 10_000_005,
    repositories: { first: "own" },
    threadDiffBytes: 10_000_000,
    threadDiffMarked: true,
    expected: [],
    repositoryCalls: [],
  },
  {
    name: "the thread patch fits exactly",
    threadBytes: 10_000_000,
    repositories: { first: "own", second: "own" },
    threadDiffBytes: 10_000_000 + MARKER.length,
    threadDiffMarked: true,
    expected: [],
    repositoryCalls: ["first numstat", "second numstat", "first numstat"],
  },
  {
    name: "the only repository left holds nothing but a pull",
    threadBytes: 10_000_000,
    repositories: { first: "imported" },
    threadDiffBytes: 10_000_000,
    threadDiffMarked: false,
    expected: [],
    repositoryCalls: ["first numstat", "first numstat"],
  },
  {
    name: "an earlier repository used the rest",
    threadBytes: 10_000_000 - OWN_PATCH.length,
    repositories: { first: "own", second: "own" },
    threadDiffBytes: 10_000_000 - OWN_PATCH.length,
    threadDiffMarked: false,
    expected: [{ name: "first", diff: `${OWN_PATCH}${MARKER}` }],
    repositoryCalls: [
      "first numstat",
      "second numstat",
      "first numstat",
      "first patch",
      "second numstat",
    ],
  },
] as const)("reads no repository patch once the diff budget is spent: $name", (testCase) => {
  const seed = defaultSeed();
  const header = "diff --git a/file.ts b/file.ts\n";
  const threadPatch = header + "x".repeat(testCase.threadBytes - header.length);
  const tracked = Object.entries(testCase.repositories).map(([name, kind]) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    const cwd = `/work/${name}`;
    return {
      name,
      kind,
      cwd,
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: [null, firstRunId].map((runId, ordinalWithinScope) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  });
  const repositoryCalls: string[] = [];
  const layer = queryLayer({
    authoredPaths: new Set(["file.ts", "own.ts"]),
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        const repository = tracked.find((entry) => entry.cwd === input.cwd);
        const format = input.format === "numstat" ? "numstat" : "patch";
        if (repository !== undefined) repositoryCalls.push(`${repository.name} ${format}`);
        if (format === "numstat") {
          const file = repository === undefined ? "file.ts" : `${repository.kind}.ts`;
          return `1\t0\t${file === "imported.ts" ? "upstream.ts" : file}\0`;
        }
        const patch = repository === undefined ? threadPatch : OWN_PATCH;
        return patch.slice(0, input.maxOutputBytes);
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        ...tracked.map((entry) => entry.scope),
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...tracked.flatMap((entry) => entry.checkpoints),
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });

    assert.strictEqual(result.diff.length, testCase.threadDiffBytes);
    assert.strictEqual(result.diff.endsWith(MARKER), testCase.threadDiffMarked);
    assert.deepEqual(
      result.repositories?.map(({ name, diff }) => ({ name, diff })),
      [...testCase.expected],
    );
    assert.deepEqual(repositoryCalls, [...testCase.repositoryCalls]);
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

it.effect(
  "opens a turn diff from its materialized predecessor when the previous turn row is not ready",
  () => {
    const firstRef = CheckpointRef.make("refs/t3/test/ordinal/1");
    const nextRef = CheckpointRef.make("refs/t3/test/ordinal/2");
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const availableRefs = new Set<CheckpointRef>([firstRef]);

    return Effect.gen(function* () {
      yield* seedCheckpointThread({
        runs: [
          makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
          makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
        ],
        scopes: [makeCheckpointScope(threadId, firstScopeId, NOW, { runId: secondRunId })],
        checkpoints: [
          makeCheckpoint(threadId, firstScopeId, 1, NOW, {
            runId: firstRunId,
            appRunOrdinal: 1,
            status: "missing",
            ref: firstRef,
          }),
          makeCheckpoint(threadId, firstScopeId, 2, NOW, {
            runId: secondRunId,
            appRunOrdinal: 2,
            status: "ready",
            ref: nextRef,
          }),
        ],
      });

      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const fromParent = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      assert.strictEqual(fromParent.diff, "recovered diff");
      assert.deepEqual(
        calls.map((input) => ({ from: input.fromCheckpointRef, to: input.toCheckpointRef })),
        [{ from: firstRef, to: nextRef }],
      );

      availableRefs.delete(firstRef);
      const error = yield* query
        .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 })
        .pipe(Effect.flip);
      assert.instanceOf(error, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: error.checkpoint, turnCount: error.turnCount },
        { checkpoint: "from", turnCount: 1 },
      );
    }).pipe(
      Effect.provide(
        queryLayer({
          hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(availableRefs.has(checkpointRef)),
          diffCheckpoints: (input) =>
            Effect.sync(() => {
              calls.push(input);
              return "recovered diff";
            }),
        }),
      ),
    );
  },
);

it.effect("resolves full-thread and multi-turn diffs after initializing Git mid-thread", () => {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const firstRef = CheckpointRef.make("refs/t3/test/ordinal/1");
  const secondRef = CheckpointRef.make("refs/t3/test/ordinal/2");
  const thirdRef = CheckpointRef.make("refs/t3/test/ordinal/3");
  const calls: Array<{ readonly from: CheckpointRef; readonly to: CheckpointRef }> = [];
  const availableRefs = new Set<CheckpointRef>([firstRef, secondRef, thirdRef]);

  return Effect.gen(function* () {
    const baselineRef = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    yield* seedCheckpointThread({
      runs: [
        makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
        makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
        makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
      ],
      scopes: [makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId })],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 0, NOW, { status: "missing", ref: baselineRef }),
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          status: "missing",
          ref: firstRef,
        }),
        makeCheckpoint(threadId, firstScopeId, 2, NOW, {
          runId: secondRunId,
          appRunOrdinal: 2,
          ref: secondRef,
        }),
        makeCheckpoint(threadId, firstScopeId, 3, NOW, {
          runId: thirdRunId,
          appRunOrdinal: 3,
          ref: thirdRef,
        }),
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
    assert.deepEqual(calls, [
      { from: firstRef, to: thirdRef },
      { from: firstRef, to: thirdRef },
    ]);

    availableRefs.delete(firstRef);
    const multiTurnError = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 })
      .pipe(Effect.flip);
    assert.instanceOf(multiTurnError, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: multiTurnError.checkpoint, turnCount: multiTurnError.turnCount },
      { checkpoint: "from", turnCount: 1 },
    );
    const fullToTwoError = yield* query
      .getFullThreadDiff({ threadId, toTurnCount: 2 })
      .pipe(Effect.flip);
    assert.instanceOf(fullToTwoError, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: fullToTwoError.checkpoint, turnCount: fullToTwoError.turnCount },
      { checkpoint: "from", turnCount: 0 },
    );
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: secondRef, to: thirdRef });

    availableRefs.add(baselineRef);
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: baselineRef, to: thirdRef });
  }).pipe(
    Effect.provide(
      queryLayer({
        hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(availableRefs.has(checkpointRef)),
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push({ from: input.fromCheckpointRef, to: input.toCheckpointRef });
            return "recovered diff";
          }),
      }),
    ),
  );
});

const minute = (minutes: number) => DateTime.add(NOW, { minutes });

/** Three turns in one folder, captured at minutes 10, 20 and 30; a baseline is never earlier. */
const seedThreeTurns = (
  tid: ThreadId,
  cwd: string,
  turn2: Pick<OrchestrationV2Checkpoint, "snapshotAt" | "cwd"> = {},
) => {
  const scopeId = CheckpointScopeId.make(`scope:${tid}`);
  const ordinals = [1, 2, 3];
  return seedCheckpointThread({
    threadId: tid,
    runs: ordinals.map((ordinal) =>
      makeRun(tid, RunId.make(`run:${tid}:${ordinal}`), minute(ordinal * 10 - 5), {
        ordinal,
        completedAt: minute(ordinal * 10),
      }),
    ),
    scopes: [makeCheckpointScope(tid, scopeId, NOW, { cwd })],
    checkpoints: ordinals.map((ordinal) =>
      makeCheckpoint(tid, scopeId, ordinal, minute(ordinal * 10), {
        runId: RunId.make(`run:${tid}:${ordinal}`),
        appRunOrdinal: ordinal,
        ...(ordinal === 2 ? turn2 : {}),
      }),
    ),
  });
};

it.effect("marks a turn only when another thread's run could have changed its folder", () => {
  // Turn 2 spans minutes 10 to 20.
  const peers: ReadonlyArray<{
    readonly name: string;
    readonly run: Partial<OrchestrationV2Run>;
    /** Each thread's folder now, when it is not the one they shared. */
    readonly cwd?: string;
    readonly ownCwd?: string;
    readonly capturedInShared?: true;
    readonly snapshotAt?: DateTime.Utc;
    readonly shared: boolean;
  }> = [
    { name: "running", run: { status: "running", startedAt: minute(1) }, shared: true },
    { name: "ended in it", run: { startedAt: minute(1), completedAt: minute(11) }, shared: true },
    {
      name: "cancelled after starting",
      run: { status: "cancelled", startedAt: minute(12), completedAt: minute(13) },
      shared: true,
    },
    { name: "ended before", run: { startedAt: minute(1), completedAt: minute(9) }, shared: false },
    {
      name: "started after",
      run: { startedAt: minute(21), completedAt: minute(22) },
      shared: false,
    },
    {
      name: "started while the snapshot waited for the folder",
      run: { startedAt: minute(21), completedAt: minute(22) },
      snapshotAt: minute(23),
      shared: true,
    },
    { name: "queued", run: { status: "queued" }, shared: false },
    {
      name: "cancelled in the queue",
      run: { status: "cancelled", startedAt: null, completedAt: minute(15) },
      shared: false,
    },
    {
      name: "another folder",
      run: { status: "running", startedAt: minute(1) },
      cwd: "/elsewhere",
      shared: false,
    },
    {
      name: "moved to another folder since",
      run: { startedAt: minute(1), completedAt: minute(11) },
      cwd: "/elsewhere",
      capturedInShared: true,
      shared: true,
    },
    {
      name: "this thread moved to another folder since",
      run: { startedAt: minute(1), completedAt: minute(11) },
      ownCwd: "/moved",
      shared: true,
    },
  ];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    for (const [index, peer] of peers.entries()) {
      const tid = ThreadId.make(`thread:shared:${index}`);
      const peerId = ThreadId.make(`thread:peer:${index}`);
      const folder = `/shared/${index}`;
      const peerRunId = RunId.make(`run:${peerId}`);
      const peerScopeId = CheckpointScopeId.make(`scope:${peerId}`);
      yield* seedThreeTurns(tid, peer.ownCwd ?? folder, {
        cwd: folder,
        ...(peer.snapshotAt === undefined ? {} : { snapshotAt: peer.snapshotAt }),
      });
      yield* seedCheckpointThread({
        threadId: peerId,
        runs: [makeRun(peerId, peerRunId, NOW, peer.run)],
        scopes: [makeCheckpointScope(peerId, peerScopeId, NOW, { cwd: peer.cwd ?? folder })],
        checkpoints: peer.capturedInShared
          ? [makeCheckpoint(peerId, peerScopeId, 1, minute(11), { runId: peerRunId, cwd: folder })]
          : [],
      });
      const turn = yield* query.getTurnDiff({ threadId: tid, fromTurnCount: 1, toTurnCount: 2 });
      assert.strictEqual(turn.sharedCheckout !== undefined, peer.shared, peer.name);
    }
  }).pipe(Effect.provide(queryLayer({})));
});

it.effect(
  "lists the edits this thread's provider completed in the range, or no split at all",
  () => {
    const childId = ThreadId.make("thread:checkpoint-diff-v2:child");
    const peerId = ThreadId.make("thread:checkpoint-diff-v2:peer");
    return Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      yield* seedThreeTurns(threadId, "/repo");
      yield* projections.apply(threadCreatedEvent("seed:child", makeThread(childId, NOW)));
      yield* seedCheckpointThread({
        threadId: peerId,
        runs: [makeRun(peerId, RunId.make("run:peer"), NOW, { status: "running" })],
        scopes: [makeCheckpointScope(peerId, CheckpointScopeId.make("scope:peer"), NOW)],
        checkpoints: [],
      });
      yield* projections.apply({
        id: EventId.make("seed:subagent"),
        type: "subagent.updated",
        threadId,
        occurredAt: NOW,
        payload: {
          id: NodeId.make("node:subagent"),
          threadId,
          runId: null,
          parentNodeId: NodeId.make("node:parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: TEST_PROVIDER_DRIVER,
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          providerThreadId: null,
          childThreadId: childId,
          nativeTaskRef: null,
          prompt: "",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: NOW,
          completedAt: null,
          updatedAt: NOW,
        },
      });
      const edits: ReadonlyArray<
        readonly [
          thread: ThreadId,
          turn: number | null,
          at: number,
          edit: Partial<Extract<OrchestrationV2TurnItem, { type: "file_change" }>>,
        ]
      > = [
        [threadId, 1, 6, { fileName: "turn-1.ts" }],
        [threadId, 2, 16, { fileName: "src/turn-2.ts" }],
        [threadId, 3, 26, { fileName: "/repo/turn-3.ts" }],
        [
          threadId,
          3,
          26,
          {
            fileName: "2 files",
            changes: [
              { operation: "rename", path: "new.ts", oldPath: "old.ts" },
              { operation: "delete", path: "gone.ts" },
            ],
          },
        ],
        [threadId, 3, 27, { fileName: "failed.ts", status: "failed" }],
        [threadId, 3, 27, { fileName: "/outside.ts" }],
        [childId, null, 7, { fileName: "earlier-subagent.ts" }],
        [childId, null, 27, { fileName: "subagent.ts" }],
        [peerId, null, 27, { fileName: "peer.ts" }],
      ];
      for (const [index, [tid, turn, at, edit]] of edits.entries()) {
        yield* projections.apply(
          turnItemUpdatedEvent(`seed:edit:${index}`, {
            id: TurnItemId.make(`item:edit:${index}`),
            threadId: tid,
            runId: turn === null ? null : RunId.make(`run:${tid}:${turn}`),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index,
            status: "completed",
            title: null,
            startedAt: minute(at),
            completedAt: minute(at),
            updatedAt: minute(at),
            type: "file_change",
            fileName: "",
            ...edit,
          }),
        );
      }

      const range = { threadId, fromTurnCount: 1, toTurnCount: 3 };
      const { sharedCheckout, ...plain } = yield* query.getTurnDiff(range);
      assert.sameMembers(
        [...(sharedCheckout?.editedPaths ?? [])],
        ["src/turn-2.ts", "turn-3.ts", "new.ts", "old.ts", "gone.ts", "subagent.ts"],
      );

      // Rows it cannot read cost the split, never the diff.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{'
      WHERE turn_item_id = 'item:edit:1'`;
      assert.deepEqual(yield* query.getTurnDiff(range), plain);
    }).pipe(Effect.provide(queryLayer({})));
  },
);

/** Another thread at work in `cwd` throughout, and edits this thread's provider reported in turn 2. */
const seedPeerAndEdits = Effect.fnUntraced(function* (cwd: string, edits: ReadonlyArray<string>) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const peerId = ThreadId.make("thread:checkpoint-diff-v2:peer");
  yield* seedCheckpointThread({
    threadId: peerId,
    runs: [makeRun(peerId, RunId.make("run:peer"), NOW, { status: "running" })],
    scopes: [makeCheckpointScope(peerId, CheckpointScopeId.make("scope:peer"), NOW, { cwd })],
    checkpoints: [],
  });
  for (const [index, fileName] of edits.entries()) {
    yield* projections.apply(
      turnItemUpdatedEvent(`seed:own:${index}`, {
        id: TurnItemId.make(`item:own:${index}`),
        threadId,
        runId: RunId.make(`run:${threadId}:2`),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index,
        status: "completed",
        title: null,
        startedAt: minute(16),
        completedAt: minute(16),
        updatedAt: minute(16),
        type: "file_change",
        fileName,
      }),
    );
  }
});

it.effect("follows a link to the thread's folder, never one inside it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const temporary = yield* Effect.flatMap(fs.makeTempDirectoryScoped(), fs.realPath);
    const real = path.join(temporary, "real");
    const linked = path.join(temporary, "linked");
    yield* fs.makeDirectory(path.join(real, ".git"), { recursive: true });
    yield* fs.makeDirectory(path.join(real, "one"));
    yield* fs.symlink(real, linked);
    yield* fs.writeFileString(path.join(real, "one", "x.ts"), "");
    yield* fs.symlink(path.join(real, "one"), path.join(real, "alias"));
    yield* seedThreeTurns(threadId, linked);
    yield* seedPeerAndEdits(real, [
      path.join(linked, "a.ts"),
      path.join(real, "b.ts"),
      "c.ts",
      "alias/x.ts",
    ]);
    const turn = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    // The link inside may point elsewhere by now, or may have when the edit was made.
    assert.sameMembers(
      [...(turn.sharedCheckout?.editedPaths ?? [])],
      ["a.ts", "b.ts", "c.ts", "alias/x.ts"],
    );
  }).pipe(Effect.scoped, Effect.provide(queryLayer({}))),
);

it.effect("confirms no name that also stands for a file only another thread edited", () => {
  // Below a checkout's root, `lib/x` is `lib/x` in the checkout's patch and `app/lib/x` in the
  // repository's. A name can also hold ` b/`, which Git leaves unquoted in a header.
  const patchOf = (...files: ReadonlyArray<string>) =>
    files.map((file) => `diff --git a/${file} b/${file}\n`).join("");
  const layer = queryLayer({
    diffCheckpoints: ({ cwd, format }) =>
      Effect.succeed(
        format === "numstat"
          ? "1\t0\tfile\0"
          : cwd.endsWith("lib")
            ? patchOf("peer-in-repository", "peer b/in-checkout", "both", "own")
            : patchOf("lib/peer b/in-checkout", "lib/both"),
      ),
  });
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const root = yield* Effect.flatMap(fs.makeTempDirectoryScoped(), fs.realPath);
    const app = path.join(root, "app");
    const library = path.join(app, "lib");
    yield* fs.makeDirectory(path.join(root, ".git"));
    yield* fs.makeDirectory(path.join(library, ".git"), { recursive: true });
    yield* seedThreeTurns(threadId, app);
    const scopeId = CheckpointScopeId.make("scope:library");
    yield* projections.apply(
      checkpointScopeCreatedEvent(
        "seed:library",
        makeCheckpointScope(threadId, scopeId, NOW, {
          kind: "manual",
          advancesAppRunCount: false,
          cwd: library,
          label: "lib",
          repositoryPath: library,
        }),
      ),
    );
    for (const ordinal of [1, 2]) {
      yield* projections.apply(
        checkpointCapturedEvent(
          `seed:library:${ordinal}`,
          makeCheckpoint(threadId, scopeId, ordinal, NOW, {
            runId: ordinal === 1 ? null : RunId.make(`run:${threadId}:2`),
          }),
        ),
      );
    }
    yield* seedPeerAndEdits(root, [
      path.join(root, "lib", "peer-in-repository"),
      path.join(library, "peer b/in-checkout"),
      path.join(root, "lib", "both"),
      path.join(library, "both"),
      path.join(library, "own"),
    ]);
    const turn = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turn.sharedCheckout?.editedPaths.filter((name) => name.startsWith("lib/")),
      ["lib/both", "lib/own"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer));
});
