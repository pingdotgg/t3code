import type { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  OrchestrationGetTurnDiffResult,
  type OrchestrationGetFullThreadDiffInput,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationGetTurnDiffInput,
  type OrchestrationGetTurnDiffResult as OrchestrationGetTurnDiffResultType,
  type ThreadTurnRepositoryDiff,
} from "@t3tools/contracts/checkpointDiff";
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
import { preflightDiff } from "@t3tools/srp-engine/engine";

import { collapseBinaryFormatPatches } from "../vcs/binaryFormatDiff.ts";
import { isGitImport, parseTurnDiffFilesFromNumstat, type TurnDiffFileSummary } from "./Diffs.ts";

// Windows limits a command line to 32,767 characters. Leave room for the rest of git's arguments.
const MAX_PATHSPEC_CHARS = 24_000;
const REPOSITORY_DIFF_CONCURRENCY = 6;
const TRUNCATED_MARKER_BYTES = Buffer.byteLength(CHECKPOINT_DIFF_TRUNCATED_MARKER);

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
  srpPreflight?: OrchestrationGetTurnDiffResultType["srpPreflight"],
): OrchestrationGetTurnDiffResultType {
  return {
    threadId: input.threadId,
    fromTurnCount: input.fromTurnCount,
    toTurnCount: input.toTurnCount,
    diff,
    ...(repositories === undefined ? {} : { repositories }),
    ...(srpPreflight === undefined ? {} : { srpPreflight }),
  };
}

/**
 * SRP preflight of the turn's diff against the repository's declared
 * contracts, attached to the diff result. Absent without a `.srp/`
 * declaration; the gate verdict rides along. A preflight failure must
 * not fail the diff itself.
 */
function srpPreflightForDiff(
  repositoryRoot: string,
  diff: string,
): OrchestrationGetTurnDiffResultType["srpPreflight"] {
  try {
    const result = preflightDiff(repositoryRoot, diff);
    if (result.status !== "declared") return undefined;
    return {
      status: result.status,
      touchedContracts: [...result.touchedContracts],
      warnings: result.warnings.map((warning) => ({ ...warning })),
      coveredBy: [...result.coveredBy],
      gate: result.gate,
      requiredAction: result.requiredAction,
    };
  } catch {
    return undefined;
  }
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
    comparison: Comparison,
    maxBytes: number,
  ) {
    const retainedFiles = yield* retainedFilePaths(comparison);
    const pathBatches = retainedFiles === null ? [undefined] : batchFilePaths(retainedFiles);
    let diff = "";
    let remainingBytes = maxBytes;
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
            Buffer.from(diff).subarray(0, Math.max(0, maxBytes - TRUNCATED_MARKER_BYTES)),
            { stream: true },
          ) + CHECKPOINT_DIFF_TRUNCATED_MARKER;
        break;
      }
      remainingBytes -= patchBytes;
    }
    return diff;
  });

  // A numstat finds the few repositories a turn changed before any patch is built; their patches
  // share what the thread's own patch left. Once only the truncation marker would fit, none is
  // read: a marker-only section cannot be parsed and makes clients show the whole turn as raw
  // text. The last patch returned carries the marker when authored changes are left out.
  const repositoryDiffs = Effect.fn("CheckpointDiffQuery.repositoryDiffs")(function* (input: {
    readonly projection: ProjectionCheckpointContext;
    readonly threadCwd: string;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
    readonly ignoreWhitespace: boolean;
    readonly nested: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly threadDiff: string;
  }) {
    let threadDiff = input.threadDiff;
    let remainingBytes = Math.max(
      0,
      CHECKPOINT_DIFF_MAX_OUTPUT_BYTES - Buffer.byteLength(threadDiff),
    );
    const repositories: Array<ThreadTurnRepositoryDiff> = [];
    if (
      remainingBytes <= TRUNCATED_MARKER_BYTES &&
      threadDiff.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER)
    ) {
      return { threadDiff, repositories };
    }
    const changed = yield* Effect.forEach(
      input.projection.checkpointScopes.filter((scope) => typeof scope.repositoryPath === "string"),
      Effect.fnUntraced(function* (scope) {
        const recorded = input.projection.checkpoints.filter(
          (checkpoint) => checkpoint.scopeId === scope.id,
        );
        // The turn after a failed snapshot can save its start under that ref; the record stays.
        const failedStart = recorded.find(
          (checkpoint) =>
            checkpoint.status === "error" && checkpoint.ordinalWithinScope === input.fromTurnCount,
        );
        const startSaved =
          failedStart !== undefined &&
          (yield* checkpointStore
            .hasCheckpointRef({ cwd: scope.cwd, checkpointRef: failedStart.ref })
            .pipe(Effect.orElseSucceed(() => false)));
        const range = repositoryDiffRange(
          startSaved
            ? recorded.map((checkpoint) =>
                checkpoint === failedStart
                  ? { ...checkpoint, status: "ready" as const }
                  : checkpoint,
              )
            : recorded,
          input,
        );
        if (range === undefined) return [];
        const excludePaths = input.nested.get(scope.id);
        const comparison: Comparison = {
          cwd: scope.cwd,
          fromCheckpointRef: range.from.ref,
          toCheckpointRef: range.to.ref,
          fallbackFromToHead: false,
          ignoreWhitespace: input.ignoreWhitespace,
          ...(excludePaths === undefined ? {} : { excludePaths }),
        };
        return yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }).pipe(
          Effect.map((numstat) => (numstat === "" ? [] : [{ scope, comparison }])),
          Effect.catch((cause) =>
            Effect.logWarning("checkpoint repository diff unavailable", {
              scopeId: scope.id,
              cause: String(cause),
            }).pipe(Effect.as([])),
          ),
        );
      }),
      { concurrency: REPOSITORY_DIFF_CONCURRENCY },
    );
    for (const { scope, comparison } of changed.flat()) {
      if (remainingBytes <= TRUNCATED_MARKER_BYTES) {
        const last = repositories.at(-1);
        if ((last?.diff ?? threadDiff).endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER)) break;
        // A numstat that lists only what a pull brought in leaves nothing out.
        const retainedFiles = yield* retainedFilePaths(comparison);
        if (retainedFiles?.length === 0) continue;
        // Appended past the budget, as the marker-only section was, so nothing is re-encoded.
        if (last === undefined) {
          threadDiff += CHECKPOINT_DIFF_TRUNCATED_MARKER;
        } else {
          repositories[repositories.length - 1] = {
            ...last,
            diff: last.diff + CHECKPOINT_DIFF_TRUNCATED_MARKER,
          };
        }
        break;
      }
      const diff = yield* patchBetween(comparison, remainingBytes).pipe(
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
        repositoryPath: scope.repositoryPath ?? scope.cwd,
        relativePath: path.relative(input.threadCwd, scope.cwd).split(path.sep).join("/"),
        diff,
      });
    }
    return { threadDiff, repositories };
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
      // Settled runs capture a checkpoint (RunExecutionService), so they are turns with a diff.
      const turnRunIds = new Set(
        projection.runs
          .filter(
            (run) =>
              run.status === "completed" ||
              run.status === "interrupted" ||
              run.status === "cancelled" ||
              run.status === "failed",
          )
          .map((run) => run.id),
      );
      const isOneTurn = input.toTurnCount === input.fromTurnCount + 1;
      const hasRepositories = projection.checkpointScopes.some(
        (scope) => typeof scope.repositoryPath === "string",
      );
      // A thread folder that is not a Git repository records missing checkpoints; its turns still
      // exist, for the repositories inside it and as an empty patch while none of them changed.
      const turnCheckpoints = projection.checkpoints.filter(
        (checkpoint) =>
          (checkpoint.status === "ready" ||
            checkpoint.status === "missing" ||
            // A failed snapshot of the thread folder leaves the turn's other repositories.
            (checkpoint.status === "error" && hasRepositories && isOneTurn)) &&
          checkpoint.appRunOrdinal !== null &&
          checkpoint.runId !== null &&
          turnRunIds.has(checkpoint.runId),
      );
      const readyCheckpoints = turnCheckpoints.filter(
        (checkpoint) => checkpoint.status === "ready",
      );
      const maxTurnCount = turnCheckpoints.reduce(
        (max, checkpoint) => Math.max(max, checkpoint.appRunOrdinal ?? 0),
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

      const toCheckpoint = turnCheckpoints.find(
        (checkpoint) => checkpoint.appRunOrdinal === input.toTurnCount,
      );
      if (toCheckpoint === undefined) {
        return yield* new CheckpointRefUnavailableError({
          operation,
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          checkpoint: "to",
        });
      }

      const toScope = projection.checkpointScopes.find(
        (scope) => scope.id === toCheckpoint.scopeId,
      );
      if (toScope === undefined) {
        return yield* new CheckpointWorkspacePathMissingError({
          operation,
          threadId: input.threadId,
        });
      }

      const nested = hasRepositories
        ? yield* nestedScopePaths([
            toScope,
            // A folder that became a repository after the range still belongs to the thread's patch.
            ...projection.checkpointScopes.filter(
              (scope) =>
                typeof scope.repositoryPath === "string" &&
                projection.checkpoints.some(
                  (checkpoint) =>
                    checkpoint.scopeId === scope.id &&
                    checkpoint.runId !== null &&
                    checkpoint.ordinalWithinScope <= input.toTurnCount,
                ),
            ),
          ]).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )
        : undefined;
      const withRepositories = Effect.fnUntraced(function* (diff: string) {
        const withTracked =
          nested === undefined
            ? undefined
            : yield* repositoryDiffs({
                projection,
                threadCwd: toScope.cwd,
                fromTurnCount: input.fromTurnCount,
                toTurnCount: input.toTurnCount,
                ignoreWhitespace,
                nested,
                threadDiff: diff,
              });
        const turnDiff = buildTurnDiffResult(
          input,
          withTracked?.threadDiff ?? diff,
          withTracked?.repositories,
          srpPreflightForDiff(
            toScope.cwd,
            [
              withTracked?.threadDiff ?? diff,
              ...(withTracked?.repositories ?? []).map((repository) => repository.diff),
            ].join("\n"),
          ),
        );
        if (!isTurnDiffResult(turnDiff)) {
          return yield* new CheckpointDiffResultInvalidError({
            operation,
            threadId: input.threadId,
          });
        }
        return turnDiff;
      });
      if (toCheckpoint.status === "missing") return yield* withRepositories("");
      // Only for one turn, as its summary lists the same files; a longer range would look complete.
      const repositoriesAlone = Effect.fnUntraced(function* (checkpoint: "from" | "to") {
        const turnDiff = isOneTurn ? yield* withRepositories("") : undefined;
        if ((turnDiff?.repositories?.length ?? 0) > 0) return turnDiff!;
        return yield* new CheckpointRefUnavailableError({
          operation,
          threadId: input.threadId,
          turnCount: checkpoint === "from" ? input.fromTurnCount : input.toTurnCount,
          checkpoint,
        });
      });
      if (toCheckpoint.status === "error") return yield* repositoriesAlone("to");

      const hasRef = (checkpointRef: CheckpointRef) =>
        checkpointStore
          .hasCheckpointRef({ cwd: toScope.cwd, checkpointRef })
          .pipe(Effect.orElseSucceed(() => false));
      const isSingleTurn = input.fromTurnCount > 0 && isOneTurn;

      // Capture compares against the preceding scope ordinal, even when that
      // checkpoint belongs to a stopped run, has no run, or kept a non-ready run row
      // whose baseline ref was later captured in Git.
      const parentCheckpoint = isSingleTurn
        ? projection.checkpoints.find(
            (checkpoint) =>
              checkpoint.status !== "stale" &&
              checkpoint.scopeId === toCheckpoint.scopeId &&
              checkpoint.ordinalWithinScope === toCheckpoint.ordinalWithinScope - 1,
          )
        : undefined;
      const parentCheckpointRef =
        parentCheckpoint === undefined
          ? undefined
          : parentCheckpoint.status === "ready" || (yield* hasRef(parentCheckpoint.ref))
            ? parentCheckpoint.ref
            : undefined;

      const firstScope =
        input.fromTurnCount === 0
          ? projection.checkpointScopes.find((scope) => scope.kind === "root_run")
          : undefined;
      let fromCheckpointRef =
        input.fromTurnCount === 0
          ? firstScope === undefined
            ? undefined
            : yield* checkpointRefForScopeOrdinal({
                scopeId: firstScope.id,
                ordinalWithinScope: 0,
              }).pipe(Effect.provideService(Digest.Digest, digest))
          : (parentCheckpointRef ??
            readyCheckpoints.find((checkpoint) => checkpoint.appRunOrdinal === input.fromTurnCount)
              ?.ref);
      const missingBaseline =
        input.fromTurnCount === 0 &&
        firstScope !== undefined &&
        fromCheckpointRef !== undefined &&
        projection.checkpoints.some(
          (checkpoint) =>
            checkpoint.scopeId === firstScope.id &&
            checkpoint.ordinalWithinScope === 0 &&
            (checkpoint.status === "missing" || checkpoint.status === "error"),
        ) &&
        // A failed lookup must not drop the baseline: that would return a partial diff.
        !(yield* checkpointStore.hasCheckpointRef({
          cwd: toScope.cwd,
          checkpointRef: fromCheckpointRef,
        }));
      if (missingBaseline) fromCheckpointRef = undefined;
      if (missingBaseline || (input.fromTurnCount > 0 && fromCheckpointRef === undefined)) {
        const candidates = projection.checkpoints
          .filter(
            (checkpoint) =>
              checkpoint.scopeId === toScope.id &&
              checkpoint.status !== "stale" &&
              (checkpoint.runId === null || turnRunIds.has(checkpoint.runId)) &&
              (input.fromTurnCount === 0
                ? checkpoint.ordinalWithinScope > 0
                : checkpoint.appRunOrdinal === input.fromTurnCount && checkpoint.runId !== null),
          )
          .toSorted((left, right) => left.ordinalWithinScope - right.ordinalWithinScope);
        for (const candidate of candidates) {
          if (
            candidate.ordinalWithinScope < toCheckpoint.ordinalWithinScope &&
            (candidate.status === "ready" || (yield* hasRef(candidate.ref)))
          ) {
            fromCheckpointRef = candidate.ref;
            break;
          }
        }
      }
      if (fromCheckpointRef === undefined) return yield* repositoriesAlone("from");

      const excludePaths = nested?.get(toScope.id);
      const diff = yield* patchBetween(
        {
          cwd: toScope.cwd,
          fromCheckpointRef,
          toCheckpointRef: toCheckpoint.ref,
          fallbackFromToHead: false,
          ignoreWhitespace,
          ...(excludePaths === undefined ? {} : { excludePaths }),
        },
        CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
      );
      return yield* withRepositories(diff);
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
