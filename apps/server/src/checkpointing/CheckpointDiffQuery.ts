import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type CheckpointRef,
  OrchestrationGetTurnDiffResult,
  type OrchestrationGetFullThreadDiffInput,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationGetTurnDiffInput,
  type OrchestrationGetTurnDiffResult as OrchestrationGetTurnDiffResultType,
  type ThreadId,
  type ThreadTurnRepositoryDiff,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES } from "../vcs/VcsDriver.ts";
import {
  checkpointRefForScopeOrdinal,
  nestedScopePaths,
} from "../orchestration-v2/CheckpointService.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  CheckpointDiffResultInvalidError,
  CheckpointRefUnavailableError,
  CheckpointThreadNotFoundError,
  CheckpointTurnRangeUnavailableError,
  CheckpointWorkspacePathMissingError,
  type CheckpointServiceError,
} from "./Errors.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { collapseBinaryFormatPatches } from "../vcs/binaryFormatDiff.ts";
import { isGitImport, parseTurnDiffFilesFromNumstat, type TurnDiffFileSummary } from "./Diffs.ts";

// Windows limits a command line to 32,767 characters. Leave room for the rest of git's arguments.
const MAX_PATHSPEC_CHARS = 24_000;
const REPOSITORY_DIFF_CONCURRENCY = 6;

function batchFilePaths(files: ReadonlyArray<TurnDiffFileSummary>) {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const file of files) {
    const paths = file.previousPath === undefined ? [file.path] : [file.previousPath, file.path];
    const size = paths.reduce((total, path) => total + path.length + 16, 0);
    if (batch.length > 0 && length + size > MAX_PATHSPEC_CHARS) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(...paths);
    length += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export class CheckpointDiffQuery extends Context.Service<
  CheckpointDiffQuery,
  {
    readonly getTurnDiff: (
      input: OrchestrationGetTurnDiffInput,
    ) => Effect.Effect<OrchestrationGetTurnDiffResultType, CheckpointServiceError>;

    readonly getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
    ) => Effect.Effect<OrchestrationGetFullThreadDiffResult, CheckpointServiceError>;
  }
>()("t3/checkpointing/CheckpointDiffQuery") {}

const isTurnDiffResult = Schema.is(OrchestrationGetTurnDiffResult);

function buildTurnDiffResult(
  input: {
    readonly threadId: ThreadId;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
  },
  diff: string,
  repositories?: ReadonlyArray<ThreadTurnRepositoryDiff>,
): OrchestrationGetTurnDiffResultType {
  return {
    threadId: input.threadId,
    fromTurnCount: input.fromTurnCount,
    toTurnCount: input.toTurnCount,
    diff,
    ...(repositories === undefined ? {} : { repositories }),
  };
}

type ContextCheckpoint = ProjectionCheckpointContext["checkpoints"][number];

/**
 * A repository's checkpoints for a turn range. Only turns that changed it are recorded, each with
 * the baseline before it, so the range runs from its first record to its last turn checkpoint
 * inside the range. None when no turn in the range changed it.
 */
function repositoryDiffRange(
  checkpoints: ReadonlyArray<ContextCheckpoint>,
  range: { readonly fromTurnCount: number; readonly toTurnCount: number },
): { readonly from: ContextCheckpoint; readonly to: ContextCheckpoint } | undefined {
  const ready = checkpoints
    .filter(
      (checkpoint) =>
        checkpoint.status === "ready" &&
        checkpoint.ordinalWithinScope >= range.fromTurnCount &&
        checkpoint.ordinalWithinScope <= range.toTurnCount,
    )
    .toSorted((left, right) => left.ordinalWithinScope - right.ordinalWithinScope);
  const from = ready[0];
  const to = ready.findLast((checkpoint) => checkpoint.runId !== null);
  return from === undefined || to === undefined || from === to ? undefined : { from, to };
}

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  interface Comparison {
    readonly cwd: string;
    readonly fromCheckpointRef: CheckpointRef;
    readonly toCheckpointRef: CheckpointRef;
    readonly fallbackFromToHead: false;
    readonly ignoreWhitespace: boolean;
    readonly excludePaths?: ReadonlyArray<string>;
  }

  // What a pull or rebase brought in is not the turn's work. Null keeps every changed file.
  const retainedFilePaths = Effect.fn("CheckpointDiffQuery.retainedFilePaths")(function* (
    comparison: Comparison,
  ) {
    const authoredPaths = yield* checkpointStore
      .listAuthoredPaths(comparison)
      .pipe(Effect.orElseSucceed(() => null));
    const files =
      authoredPaths === null
        ? []
        : yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }).pipe(
            Effect.map(parseTurnDiffFilesFromNumstat),
            Effect.orElseSucceed(() => []),
          );
    const retainedFiles = files.filter((file) => !isGitImport(file, authoredPaths));
    return retainedFiles.length === files.length ? null : retainedFiles;
  });

  // Selects retained paths before generating a patch, so imported bulk cannot exhaust the limit.
  const patchBetween = Effect.fn("CheckpointDiffQuery.patchBetween")(function* (
    comparisons: ReadonlyArray<Comparison>,
    maxBytes: number,
  ) {
    let diff = "";
    let remainingBytes = maxBytes;
    for (const comparison of comparisons) {
      const retainedFiles = yield* retainedFilePaths(comparison);
      const pathBatches = retainedFiles === null ? [undefined] : batchFilePaths(retainedFiles);
      for (const filePaths of pathBatches) {
        const rawPatch = yield* checkpointStore
          .diffCheckpoints({
            ...comparison,
            ...(filePaths === undefined ? {} : { filePaths }),
            // One extra byte distinguishes an exact fit from a truncated patch.
            maxOutputBytes: remainingBytes + 1,
          })
          .pipe(Effect.withSpan("checkpoint.turnDiff.diffCheckpoints"));
        const patch = collapseBinaryFormatPatches(rawPatch);
        const patchBytes = Buffer.byteLength(patch);
        diff += patch;
        if (Buffer.byteLength(rawPatch) > remainingBytes) {
          // Reserve marker space only on overflow, which may trim an earlier batch.
          // Streaming decode drops an incomplete final UTF-8 character at the byte boundary.
          diff =
            new TextDecoder().decode(
              Buffer.from(diff).subarray(
                0,
                Math.max(0, maxBytes - Buffer.byteLength(CHECKPOINT_DIFF_TRUNCATED_MARKER)),
              ),
              { stream: true },
            ) + CHECKPOINT_DIFF_TRUNCATED_MARKER;
          return diff;
        }
        remainingBytes -= patchBytes;
      }
    }
    return diff;
  });

  // A removed linked worktree's refs remain readable from another checkout of the repo.
  const readableCheckout = Effect.fnUntraced(function* (
    scopes: ProjectionCheckpointContext["checkpointScopes"],
    scope: ProjectionCheckpointContext["checkpointScopes"][number],
    checkpointRef: CheckpointRef,
  ) {
    if (
      scopes.length === 1 ||
      (yield* fileSystem.exists(scope.cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return scope.cwd;
    }
    const candidates = new Set(
      scopes
        .filter(
          (candidate) =>
            candidate.kind === scope.kind && candidate.repositoryPath === scope.repositoryPath,
        )
        .map((candidate) => candidate.cwd),
    );
    if (scope.repositoryPath != null) candidates.add(scope.repositoryPath);
    candidates.delete(scope.cwd);
    for (const cwd of candidates) {
      if (
        yield* checkpointStore
          .hasCheckpointRef({ cwd, checkpointRef })
          .pipe(Effect.orElseSucceed(() => false))
      )
        return cwd;
    }
    return scope.cwd;
  });

  interface RepositoryComparison {
    readonly scope: ProjectionCheckpointContext["checkpointScopes"][number];
    readonly threadCwd: string;
    readonly comparison: Comparison;
  }

  // Most tracked repositories are untouched in a turn. A numstat finds the few that changed
  // before any patch is built, and those patches then share what the thread's own patch left.
  const repositoryDiffs = Effect.fn("CheckpointDiffQuery.repositoryDiffs")(function* (
    comparisons: ReadonlyArray<RepositoryComparison>,
    maxBytes: number,
  ) {
    const changed = yield* Effect.forEach(
      comparisons,
      (entry) =>
        checkpointStore.diffCheckpoints({ ...entry.comparison, format: "numstat" }).pipe(
          Effect.map((numstat) => (numstat === "" ? [] : [entry])),
          Effect.catch((cause) =>
            Effect.logWarning("checkpoint repository diff unavailable", {
              scopeId: entry.scope.id,
              cause: String(cause),
            }).pipe(Effect.as([])),
          ),
        ),
      { concurrency: REPOSITORY_DIFF_CONCURRENCY },
    );
    const repositories: Array<ThreadTurnRepositoryDiff> = [];
    let remainingBytes = maxBytes;
    for (const [repositoryPath, visits] of Map.groupBy(
      changed.flat(),
      ({ scope }) => scope.repositoryPath ?? scope.cwd,
    )) {
      if (remainingBytes < Buffer.byteLength(CHECKPOINT_DIFF_TRUNCATED_MARKER)) break;
      const { scope, threadCwd } = visits[0]!;
      const diff = yield* patchBetween(
        visits.map((visit) => visit.comparison),
        remainingBytes,
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository diff unavailable", {
            scopeId: scope.id,
            cause: String(cause),
          }).pipe(Effect.as("")),
        ),
      );
      if (diff === "") continue;
      remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(diff));
      repositories.push({
        name: scope.label ?? path.basename(scope.cwd),
        repositoryPath,
        relativePath: path.relative(threadCwd, scope.cwd).split(path.sep).join("/"),
        diff,
      });
    }
    return repositories;
  });

  const getTurnDiff: CheckpointDiffQuery["Service"]["getTurnDiff"] = Effect.fn("getTurnDiff")(
    function* (input) {
      const operation = "CheckpointDiffQuery.getTurnDiff";
      const ignoreWhitespace = input.ignoreWhitespace ?? true;
      yield* Effect.annotateCurrentSpan({
        "checkpoint.thread_id": input.threadId,
        "checkpoint.from_turn_count": input.fromTurnCount,
        "checkpoint.to_turn_count": input.toTurnCount,
        "checkpoint.ignore_whitespace": ignoreWhitespace,
      });

      if (input.fromTurnCount === input.toTurnCount) {
        const emptyDiff = buildTurnDiffResult(input, "");
        if (!isTurnDiffResult(emptyDiff)) {
          return yield* new CheckpointDiffResultInvalidError({
            operation,
            threadId: input.threadId,
          });
        }
        return emptyDiff;
      }

      const projection = yield* threads.getCheckpointContext(input.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointThreadNotFoundError({
              operation,
              threadId: input.threadId,
              cause,
            }),
        ),
        Effect.withSpan("checkpoint.turnDiff.lookupContext"),
      );
      const repositoryScopes = projection.checkpointScopes.filter(
        (scope) => typeof scope.repositoryPath === "string",
      );
      const byRun = new Map(
        projection.checkpoints
          .filter(
            (checkpoint) => checkpoint.appRunOrdinal !== null && checkpoint.status !== "stale",
          )
          .map((checkpoint) => [checkpoint.runId, checkpoint]),
      );
      // A rewind or a run in another checkout can interrupt a visit without leaving a checkpoint.
      let previousScope: ContextCheckpoint["scopeId"] | undefined;
      let visitStart = 0;
      const turnCheckpoints = projection.runs.flatMap((run) => {
        if (run.status === "rolled_back") visitStart = run.ordinal;
        if (
          run.status !== "completed" &&
          run.status !== "failed" &&
          run.status !== "interrupted" &&
          run.status !== "cancelled"
        )
          return [];
        const checkpoint = byRun.get(run.id);
        const scopeId = checkpoint?.scopeId ?? run.checkpointScopeId;
        if (scopeId != null) {
          if (previousScope !== undefined && scopeId !== previousScope)
            visitStart = run.ordinal - 1;
          previousScope = scopeId;
        }
        return checkpoint === undefined
          ? []
          : [{ ...checkpoint, appRunOrdinal: run.ordinal, visitStart }];
      });
      // A folder without Git records a missing root but can still have tracked repositories.
      const isAvailable = (checkpoint: ContextCheckpoint) =>
        checkpoint.status === "ready" || checkpoint.status === "missing";
      const maxTurnCount = turnCheckpoints.reduce(
        (max, checkpoint) =>
          isAvailable(checkpoint) ? Math.max(max, checkpoint.appRunOrdinal) : max,
        0,
      );
      if (input.toTurnCount > maxTurnCount) {
        return yield* new CheckpointTurnRangeUnavailableError({
          operation,
          threadId: input.threadId,
          requestedTurnCount: input.toTurnCount,
          availableTurnCount: maxTurnCount,
        });
      }

      // A checkout may be visited more than once. Compare each visit with its own
      // starting state, including when returning to a checkout edited while we were away.
      const turns = turnCheckpoints.filter(
        (checkpoint) =>
          checkpoint.appRunOrdinal > input.fromTurnCount &&
          checkpoint.appRunOrdinal <= input.toTurnCount,
      );
      if (
        !Arr.isArrayNonEmpty(turns) ||
        Arr.lastNonEmpty(turns).appRunOrdinal !== input.toTurnCount ||
        !isAvailable(Arr.lastNonEmpty(turns))
      ) {
        return yield* new CheckpointRefUnavailableError({
          operation,
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          checkpoint: "to",
        });
      }
      const byScope = Map.groupBy(projection.checkpoints, (checkpoint) => checkpoint.scopeId);
      const roots: Comparison[] = [];
      const repositories: RepositoryComparison[] = [];
      const visits = Arr.groupWith(turns, (a, b) => a.visitStart === b.visitStart);
      for (const visit of visits) {
        // Even a failed capture can have a valid starting snapshot.
        const first = visit[0];
        const last = visit.findLast(isAvailable);
        if (last === undefined) continue;
        const root = projection.checkpointScopes.find((scope) => scope.id === first.scopeId);
        if (root === undefined) {
          return yield* new CheckpointWorkspacePathMissingError({
            operation,
            threadId: input.threadId,
          });
        }
        const checkpoints = byScope.get(root.id)!;
        // Span a missed capture only from this checkout's own turn or thread start.
        // A runless baseline at the same ordinal may belong to a discarded visit.
        const fromTurnCount =
          first === turns[0] &&
          first.visitStart <= input.fromTurnCount &&
          first.appRunOrdinal > input.fromTurnCount + 1 &&
          checkpoints.some(
            (checkpoint) =>
              checkpoint.ordinalWithinScope === input.fromTurnCount &&
              (input.fromTurnCount === 0 || checkpoint.runId !== null) &&
              checkpoint.status === "ready",
          )
            ? input.fromTurnCount
            : first.ordinalWithinScope - 1;
        const toTurnCount = last.appRunOrdinal;
        const tracked = repositoryScopes.filter(
          (scope) =>
            (scope.parentScopeId == null || scope.parentScopeId === root.id) &&
            byScope
              .get(scope.id)
              ?.some(
                (checkpoint) =>
                  checkpoint.runId !== null &&
                  checkpoint.status !== "stale" &&
                  checkpoint.ordinalWithinScope <= toTurnCount,
              ),
        );
        const nested =
          tracked.length === 0
            ? undefined
            : yield* nestedScopePaths([root, ...tracked]).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
        for (const scope of tracked) {
          const range = repositoryDiffRange(byScope.get(scope.id)!, { fromTurnCount, toTurnCount });
          if (range === undefined) continue;
          const excludePaths = nested?.get(scope.id);
          repositories.push({
            scope,
            threadCwd: root.cwd,
            comparison: {
              cwd: yield* readableCheckout(projection.checkpointScopes, scope, range.to.ref),
              fromCheckpointRef: range.from.ref,
              toCheckpointRef: range.to.ref,
              fallbackFromToHead: false,
              ignoreWhitespace,
              ...(excludePaths === undefined ? {} : { excludePaths }),
            },
          });
        }
        if (last.status === "missing") continue;
        const fromCheckpointRef =
          fromTurnCount === 0
            ? yield* checkpointRefForScopeOrdinal({ scopeId: root.id, ordinalWithinScope: 0 }).pipe(
                Effect.provideService(Digest.Digest, digest),
              )
            : checkpoints.find(
                (checkpoint) =>
                  checkpoint.status === "ready" && checkpoint.ordinalWithinScope === fromTurnCount,
              )?.ref;
        if (fromCheckpointRef === undefined) {
          return yield* new CheckpointRefUnavailableError({
            operation,
            threadId: input.threadId,
            turnCount: fromTurnCount,
            checkpoint: "from",
          });
        }
        const excludePaths = nested?.get(root.id);
        roots.push({
          cwd: yield* readableCheckout(projection.checkpointScopes, root, last.ref),
          fromCheckpointRef,
          toCheckpointRef: last.ref,
          fallbackFromToHead: false,
          ignoreWhitespace,
          ...(excludePaths === undefined ? {} : { excludePaths }),
        });
      }
      const diff = yield* patchBetween(roots, CHECKPOINT_DIFF_MAX_OUTPUT_BYTES);
      const turnDiff = buildTurnDiffResult(
        input,
        diff,
        repositoryScopes.length === 0
          ? undefined
          : yield* repositoryDiffs(
              repositories,
              Math.max(0, CHECKPOINT_DIFF_MAX_OUTPUT_BYTES - Buffer.byteLength(diff)),
            ),
      );
      if (!isTurnDiffResult(turnDiff)) {
        return yield* new CheckpointDiffResultInvalidError({ operation, threadId: input.threadId });
      }
      return turnDiff;
    },
  );

  const getFullThreadDiff: CheckpointDiffQuery["Service"]["getFullThreadDiff"] = Effect.fn(
    "CheckpointDiffQuery.getFullThreadDiff",
  )(function* (input) {
    const operation = "CheckpointDiffQuery.getFullThreadDiff";
    const ignoreWhitespace = input.ignoreWhitespace ?? true;
    yield* Effect.annotateCurrentSpan({
      "checkpoint.thread_id": input.threadId,
      "checkpoint.from_turn_count": 0,
      "checkpoint.to_turn_count": input.toTurnCount,
      "checkpoint.ignore_whitespace": ignoreWhitespace,
      "checkpoint.diff_kind": "full-thread",
    });

    if (input.toTurnCount === 0) {
      const emptyDiff = buildTurnDiffResult(
        {
          threadId: input.threadId,
          fromTurnCount: 0,
          toTurnCount: 0,
        },
        "",
      );
      if (!isTurnDiffResult(emptyDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return emptyDiff satisfies OrchestrationGetFullThreadDiffResult;
    }

    const turnDiff = yield* getTurnDiff({
      threadId: input.threadId,
      fromTurnCount: 0,
      toTurnCount: input.toTurnCount,
      ignoreWhitespace,
    });
    if (!isTurnDiffResult(turnDiff)) {
      return yield* new CheckpointDiffResultInvalidError({
        operation,
        threadId: input.threadId,
      });
    }

    return turnDiff satisfies OrchestrationGetFullThreadDiffResult;
  });

  return CheckpointDiffQuery.of({
    getTurnDiff,
    getFullThreadDiff,
  });
});

export const layer = Layer.effect(CheckpointDiffQuery, make);
