import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointRef,
  CheckpointScopeId,
  OrchestrationGetTurnDiffResult,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { CheckpointRefUnavailableError, CheckpointTurnRangeUnavailableError } from "./Errors.ts";

const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");
const decodeTurnDiffResult = Schema.decodeEffect(OrchestrationGetTurnDiffResult);

function makeProjection(): ProjectionCheckpointContext {
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "root_run", cwd: "/repo" },
    ],
    checkpoints: [
      {
        scopeId: secondScopeId,
        runId: secondRunId,
        ordinalWithinScope: 1,
        appRunOrdinal: 2,
        status: "ready",
        ref: secondRef,
      },
    ],
  };
}

function layerFor(input: {
  readonly projection: Effect.Effect<ProjectionCheckpointContext, OrchestratorProjectionError>;
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly hasCheckpointRef?: CheckpointStore.CheckpointStore["Service"]["hasCheckpointRef"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  return CheckpointDiffQuery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () => input.projection,
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
          ...(input.hasCheckpointRef === undefined
            ? {}
            : { hasCheckpointRef: input.hasCheckpointRef }),
          listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
        }),
      ),
    ),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        {
          ...projection.checkpoints[0]!,
          scopeId: firstScopeId,
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        },
        ...projection.checkpoints,
      ],
    }),
  });

  return Effect.gen(function* () {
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
  }).pipe(Effect.provide(layer));
});

function makeProjectionAfterStoppedRun(
  status: "interrupted" | "failed",
  stoppedRunCheckpoint: boolean,
) {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (
    ordinalWithinScope: number,
    runId: RunId | null,
  ): ProjectionCheckpointContext["checkpoints"][number] => ({
    scopeId: firstScopeId,
    runId,
    ordinalWithinScope,
    appRunOrdinal: runId === null ? null : ordinalWithinScope,
    status: "ready",
    ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
  });
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status },
      { id: thirdRunId, ordinal: 3, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: thirdRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "tool", cwd: "/repo" },
    ],
    checkpoints: [
      {
        ...checkpoint(2, null),
        scopeId: secondScopeId,
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      },
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  } satisfies ProjectionCheckpointContext;
}

it.effect.each([
  { status: "interrupted", stoppedRunCheckpoint: false },
  { status: "interrupted", stoppedRunCheckpoint: true },
  { status: "failed", stoppedRunCheckpoint: true },
] as const)(
  "diffs a run with status $status and the turn after it from their checkpoints (captured: $stoppedRunCheckpoint)",
  ({ status, stoppedRunCheckpoint }) => {
    const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
      Effect.succeed("diff --git a/file b/file"),
    );
    const layer = layerFor({
      projection: Effect.succeed(makeProjectionAfterStoppedRun(status, stoppedRunCheckpoint)),
      diffCheckpoints,
    });

    return Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        diffCheckpoints.mock.calls.map(([input]) => ({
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
        const [stoppedInput] = diffCheckpoints.mock.calls.at(-1)!;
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

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerStore = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcess))),
  Layer.provide(NodeServices.layer),
);
const layerTest = Layer.merge(layerStore, layerVcsProcess).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.effect("shares the turn and full-thread diff budget across real Git batches", () =>
  Effect.gen(function* () {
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

    const threadId = ThreadId.make("thread:aggregate-runtime");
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

    const patchSizes: number[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () =>
            Effect.succeed({
              runs: [{ id: runId, ordinal: 1, status: "completed" }],
              checkpointScopes: [{ id: scopeId, runId, kind: "root_run", cwd }],
              checkpoints: [
                {
                  scopeId,
                  runId,
                  ordinalWithinScope: 1,
                  appRunOrdinal: 1,
                  status: "ready",
                  ref: toCheckpointRef,
                },
              ],
            }),
        }),
      ),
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
    const turn = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId, toTurnCount: 1 });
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
  }).pipe(Effect.provide(layerTest)),
);

it.effect("truncates a storage-cut UTF-8 character without replacement text", () => {
  const prefix = "x".repeat(9_999_985);
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    diffCheckpoints: (input) =>
      Effect.succeed(
        Buffer.from(`${prefix}😀${"x".repeat(9)}😀tail`)
          .subarray(0, input.maxOutputBytes)
          .toString("utf8"),
      ),
  });
  return Effect.gen(function* () {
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
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    authoredPaths: new Set(ownPaths),
    diffCheckpoints: (input) =>
      Effect.sync(() =>
        input.format === "numstat"
          ? [...ownPaths, "upstream.ts"].map((path) => `1\t0\t${path}\0`).join("")
          : patches[patchReads++]!,
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.isTrue(result.diff === patches.join(""));
    assert.strictEqual(patchReads, 2);
  }).pipe(Effect.provide(layer));
});

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const projection = makeProjection();
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const repository = (
    name: string,
    cwd: string,
    entries: ReadonlyArray<readonly [ordinal: number, runId: RunId | null]>,
  ) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: {
        id,
        runId: firstRunId,
        kind: "manual" as const,
        cwd,
        label: name,
        repositoryPath: cwd,
      },
      checkpoints: entries.map(([ordinalWithinScope, runId]) => ({
        scopeId: id,
        runId,
        ordinalWithinScope,
        appRunOrdinal: null,
        status: "ready" as const,
        ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
      })),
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
    [1, null],
    [2, secondRunId],
  ]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [[2, secondRunId]]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [
    [2, null],
    [3, thirdRunId],
  ]);
  const diffCheckpoints = vi.fn((input: CheckpointStore.DiffCheckpointsInput) =>
    Effect.succeed(
      input.format === "numstat"
        ? "1\t0\tfile.ts\0"
        : `patch of ${input.cwd} (${input.fromCheckpointRef}..${input.toCheckpointRef})`,
    ),
  );
  const layer = layerFor({
    projection: Effect.succeed({
      runs: [...projection.runs, { id: thirdRunId, ordinal: 3, status: "completed" }],
      checkpointScopes: [
        ...projection.checkpointScopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        earlier.scope,
        spaced.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        {
          ...projection.checkpoints[0]!,
          scopeId: firstScopeId,
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        },
        ...projection.checkpoints,
        ...sibling.checkpoints,
        ...earlier.checkpoints,
        ...spaced.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    }),
    diffCheckpoints,
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* decodeTurnDiffResult(
      yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 }),
    );
    assert.deepEqual(result.repositories, [
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
      },
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "patch of /work/earlier (refs/t3/test/earlier/0..refs/t3/test/earlier/1)",
      },
      {
        name: "spaced",
        repositoryPath: "/work/repo ",
        relativePath: "../repo ",
        diff: "patch of /work/repo  (refs/t3/test/spaced/1..refs/t3/test/spaced/2)",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    const threadBaseline = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    assert.strictEqual(result.diff, `patch of /work/app (${threadBaseline}..${secondRef})`);
    assert.deepEqual(
      diffCheckpoints.mock.calls.find(([input]) => input.cwd === "/work/app")?.[0].excludePaths,
      ["packages/ui"],
    );
    const turnTwo = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turnTwo.repositories?.map((entry) => entry.name),
      ["shared", "spaced"],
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
  const projection = makeProjection();
  const header = "diff --git a/file.ts b/file.ts\n";
  const threadPatch = header + "x".repeat(testCase.threadBytes - header.length);
  const tracked = Object.entries(testCase.repositories).map(([name, kind]) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    const cwd = `/work/${name}`;
    return {
      name,
      kind,
      cwd,
      scope: {
        id,
        runId: firstRunId,
        kind: "manual" as const,
        cwd,
        label: name,
        repositoryPath: cwd,
      },
      checkpoints: [null, firstRunId].map((runId, ordinalWithinScope) => ({
        scopeId: id,
        runId,
        ordinalWithinScope,
        appRunOrdinal: null,
        status: "ready" as const,
        ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
      })),
    };
  });
  const repositoryCalls: string[] = [];
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      checkpointScopes: [
        ...projection.checkpointScopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        ...tracked.map((entry) => entry.scope),
      ],
      checkpoints: [...projection.checkpoints, ...tracked.flatMap((entry) => entry.checkpoints)],
    }),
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
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      checkpoints: projection.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    }),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(layer));
});

it.effect("starts diffs from checkpoints Git holds after initializing Git mid-thread", () => {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const ref = (ordinal: number) => CheckpointRef.make(`refs/t3/test/ordinal/${ordinal}`);
  const calls: Array<{ readonly from: CheckpointRef; readonly to: CheckpointRef }> = [];
  const availableRefs = new Set<CheckpointRef>([ref(1), ref(2), ref(3)]);
  const checkpoint = (
    ordinalWithinScope: number,
    runId: RunId | null,
    status: "missing" | "ready",
  ): ProjectionCheckpointContext["checkpoints"][number] => ({
    scopeId: firstScopeId,
    runId,
    ordinalWithinScope,
    appRunOrdinal: runId === null ? null : ordinalWithinScope,
    status,
    ref: ref(ordinalWithinScope),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const diffed = (fromTurnCount: number, toTurnCount: number) =>
      query
        .getTurnDiff({ threadId, fromTurnCount, toTurnCount })
        .pipe(Effect.map(() => calls.at(-1)));
    const unavailable = (fromTurnCount: number, toTurnCount: number) =>
      query.getTurnDiff({ threadId, fromTurnCount, toTurnCount }).pipe(Effect.flip);

    assert.deepEqual(yield* diffed(1, 2), { from: ref(1), to: ref(2) });
    assert.deepEqual(yield* diffed(1, 3), { from: ref(1), to: ref(3) });
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: ref(1), to: ref(3) });

    availableRefs.delete(ref(1));
    for (const [from, to] of [
      [1, 2],
      [1, 3],
      [0, 2],
    ] as const) {
      const error = yield* unavailable(from, to);
      assert.instanceOf(error, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: error.checkpoint, turnCount: error.turnCount },
        { checkpoint: "from", turnCount: from },
      );
    }
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: ref(2), to: ref(3) });

    const baselineRef = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    availableRefs.add(baselineRef);
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: baselineRef, to: ref(3) });
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed({
          runs: [
            { id: firstRunId, ordinal: 1, status: "completed" },
            { id: secondRunId, ordinal: 2, status: "completed" },
            { id: thirdRunId, ordinal: 3, status: "completed" },
          ],
          checkpointScopes: [
            { id: firstScopeId, runId: thirdRunId, kind: "root_run", cwd: "/repo" },
          ],
          checkpoints: [
            checkpoint(0, null, "missing"),
            checkpoint(1, firstRunId, "missing"),
            checkpoint(2, secondRunId, "ready"),
            checkpoint(3, thirdRunId, "ready"),
          ],
        }),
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
