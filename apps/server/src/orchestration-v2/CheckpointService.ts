import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { isGitImport, parseTurnDiffFilesFromNumstat } from "../checkpointing/Diffs.ts";
import type { CheckpointStoreError } from "../checkpointing/Errors.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const ROOT_CHECKPOINT_SCOPE_NAME = "root";
// The provider turn waits on the baseline, so a workspace too slow for this starts without one.
// It bounds a copy and the snapshot each; waiting on the lock lets a capture finish the same ref.
const BASELINE_CAPTURE_BUDGET = "5 seconds";
// Git processes are already capped server-wide; this keeps one thread from taking every slot.
const REPOSITORY_SCOPE_CONCURRENCY = 6;

export class CheckpointRootScopePrepareError extends Schema.TaggedError<CheckpointRootScopePrepareError>()(
  "CheckpointRootScopePrepareError",
  {
    threadId: ThreadId,
    runId: RunId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to prepare root checkpoint scope for run ${this.runId}.`;
  }
}

export class CheckpointBaselineCaptureError extends Schema.TaggedError<CheckpointBaselineCaptureError>()(
  "CheckpointBaselineCaptureError",
  {
    scopeId: CheckpointScopeId,
    ordinalWithinScope: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to capture checkpoint baseline ${this.ordinalWithinScope} for scope ${this.scopeId}.`;
  }
}

export class CheckpointCaptureError extends Schema.TaggedError<CheckpointCaptureError>()(
  "CheckpointCaptureError",
  {
    scopeId: CheckpointScopeId,
    parentCheckpointId: Schema.optional(CheckpointId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to capture checkpoint for scope ${this.scopeId}.`;
  }
}

export class CheckpointRestoreError extends Schema.TaggedError<CheckpointRestoreError>()(
  "CheckpointRestoreError",
  {
    scopeId: CheckpointScopeId,
    checkpointId: CheckpointId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to restore checkpoint ${this.checkpointId} for scope ${this.scopeId}.`;
  }
}

export class CheckpointDeleteStaleRefsError extends Schema.TaggedError<CheckpointDeleteStaleRefsError>()(
  "CheckpointDeleteStaleRefsError",
  {
    scopeId: CheckpointScopeId,
    checkpointIds: Schema.Array(CheckpointId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to delete stale checkpoint refs for scope ${this.scopeId}.`;
  }
}

export const CheckpointServiceV2Error = Schema.Union([
  CheckpointRootScopePrepareError,
  CheckpointBaselineCaptureError,
  CheckpointCaptureError,
  CheckpointRestoreError,
  CheckpointDeleteStaleRefsError,
]);
export type CheckpointServiceV2Error = typeof CheckpointServiceV2Error.Type;

const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);

/** Per scope, the other scopes' folders inside its own: relative, `/`-separated. */
type NestedScopePaths = ReadonlyMap<CheckpointScopeId, ReadonlyArray<string>>;

type CheckpointRestoreTarget = {
  readonly scope: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">;
  readonly checkpoint: Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "ref" | "status">;
};

/**
 * A scope leaves a folder that has its own scope to that scope, so a clone inside another checkout
 * is not also recorded as that checkout's gitlink. A submodule stays: its gitlink is the commit
 * its repository pins, which belongs to that repository's changes. Real paths, since a folder can
 * be reached through a symlink.
 */
export const nestedScopePaths = Effect.fn("CheckpointService.nestedScopePaths")(function* (
  scopes: ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "id" | "cwd">>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* Effect.forEach(
    scopes,
    (scope) =>
      fileSystem.realPath(scope.cwd).pipe(
        Effect.orElseSucceed(() => path.resolve(scope.cwd)),
        Effect.map((cwd) => ({ id: scope.id, cwd })),
      ),
    { concurrency: REPOSITORY_SCOPE_CONCURRENCY },
  );
  const nested = new Map<CheckpointScopeId, ReadonlyArray<string>>();
  for (const outer of resolved) {
    const prefix = outer.cwd.endsWith("/") ? outer.cwd : `${outer.cwd}/`;
    const inside = resolved.flatMap((inner) => {
      if (path.sep === "/" && !inner.cwd.startsWith(prefix)) return [];
      const relative = path.relative(outer.cwd, inner.cwd);
      return relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
        ? []
        : [relative.split(path.sep).join("/")];
    });
    if (inside.length === 0) continue;
    const submodules = new Set(
      WorkspaceFolders.parseGitmodulesPaths(
        yield* fileSystem
          .readFileString(path.join(outer.cwd, ".gitmodules"))
          .pipe(Effect.orElseSucceed(() => "")),
      ),
    );
    const excluded = [...new Set(inside)].filter(
      (relative) =>
        !submodules.has(relative) &&
        // Git does not descend into these, and rejects any pathspec inside a submodule.
        ![...inside, ...submodules].some((other) => relative.startsWith(`${other}/`)),
    );
    if (excluded.length > 0) nested.set(outer.id, excluded);
  }
  return nested as NestedScopePaths;
});

/**
 * Whether the thread's records show it in its present folder both when run `ordinal` ended and when
 * the next one began, so that a checkpoint naming no folder was taken there.
 */
export type RanHere = (ordinalWithinScope: number) => Effect.Effect<boolean>;

export interface CheckpointServiceV2Shape {
  readonly prepareRootRunScope: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly cwd: string;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2CheckpointScope, CheckpointServiceV2Error>;
  /**
   * One scope per tracked Git folder the thread reaches now, under its root scope. Ids depend only
   * on the thread and the tracked path, so every run names the same scope. Empty when the folders
   * cannot be read: the thread then runs with its root scope alone.
   */
  readonly repositoryScopes: (input: {
    readonly rootScope: OrchestrationV2CheckpointScope;
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2CheckpointScope>>;
  /** As `repositoryScopes`, but null when the folders cannot be read: a rewind must not guess. */
  readonly repositoryScopesIfReadable: (input: {
    readonly rootScope: OrchestrationV2CheckpointScope;
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2CheckpointScope> | null>;
  readonly nestedScopePaths: (
    scopes: ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "id" | "cwd">>,
  ) => Effect.Effect<NestedScopePaths>;
  readonly captureBaseline: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly ordinalWithinScope: number;
    /** An earlier checkpoint that still holds this baseline: no run since it has run. */
    readonly sourceOrdinalWithinScope?: number | undefined;
    /**
     * Also baselines the tracked repositories this thread reaches, a few at a time and all within
     * one budget, so many repositories delay a turn no longer than one. A repository that misses
     * the budget has no baseline this turn.
     */
    readonly thread?: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">;
    /** Asked only about a checkpoint from before they named their folder. */
    readonly ranHere?: RanHere | undefined;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  readonly materializeBaselineCheckpoint: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly ordinalWithinScope: number;
    /** The run materializing the baseline: its root node, and when it was requested. */
    readonly nodeId: NodeId;
    readonly capturedAt: DateTime.Utc;
    /** Records a missing checkpoint without touching git, for side chats sharing a parent's worktree. */
    readonly forceMissing?: boolean;
  }) => Effect.Effect<OrchestrationV2Checkpoint, CheckpointServiceV2Error>;
  readonly capture: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly runId: RunId | null;
    readonly nodeId: NodeId;
    readonly ordinalWithinScope: number;
    readonly appRunOrdinal: number | null;
    readonly capturedAt: DateTime.Utc;
    readonly forceMissing?: boolean;
    readonly excludePaths?: ReadonlyArray<string>;
    /** `capturesSoFar` from before an earlier wait on the folder's lock, when there was one. */
    readonly capturesBeforeLock?: number;
  }) => Effect.Effect<OrchestrationV2Checkpoint, CheckpointServiceV2Error>;
  /** How many captures have finished in a folder, for a caller that waits on it before `capture`. */
  readonly capturesSoFar: (cwd: string) => Effect.Effect<number>;
  /** Whether the size limit left this checkpoint, the last captured in its scope, or its start unsaved. */
  readonly hitSizeLimit: (
    checkpoint: Pick<OrchestrationV2Checkpoint, "id" | "scopeId">,
  ) => Effect.Effect<boolean>;
  /**
   * A tracked repository's checkpoint for a run, with the baseline before it unless that is
   * already recorded. None when the run left the repository as it found it, which costs a status
   * and, with uncommitted work in it, a copied ref instead of a capture: a project can track
   * dozens of repositories a turn never touches.
   */
  readonly captureRepository: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly ordinalWithinScope: number;
    readonly capturedAt: DateTime.Utc;
    readonly baselineCapturedAt: DateTime.Utc;
    readonly baselineRecorded: boolean;
    readonly excludePaths?: ReadonlyArray<string>;
  }) => Effect.Effect<
    Option.Option<{
      readonly baseline: OrchestrationV2Checkpoint | null;
      readonly checkpoint: OrchestrationV2Checkpoint;
    }>,
    CheckpointServiceV2Error
  >;
  /**
   * Whether the snapshot was taken in another folder than its scope has now. Scopes follow their
   * thread to another worktree, where an earlier snapshot must not be restored.
   */
  readonly isFromElsewhere: (target: {
    readonly scope: Pick<OrchestrationV2CheckpointScope, "cwd">;
    readonly checkpoint: Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "ref">;
    readonly ranHere: RanHere;
  }) => Effect.Effect<boolean, CheckpointStoreError>;
  /**
   * Checks that every target checkpoint is ready, its ref exists, and its Git index is unlocked,
   * before a rewind mutates the provider conversation.
   */
  readonly validateRestore: (input: {
    readonly targets: ReadonlyArray<CheckpointRestoreTarget>;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  /**
   * Restores a thread's folders together. Every snapshot is checked before a folder changes and
   * each folder is snapshotted first, so a restore that fails puts back the ones already
   * restored: a rewind changes all of them or none.
   */
  readonly restore: (input: {
    readonly targets: ReadonlyArray<CheckpointRestoreTarget>;
    /** Every folder of the thread with checkpoints of its own; a restore leaves the others' alone. */
    readonly scopes: ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "id" | "cwd">>;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  readonly deleteStaleRefs: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  /**
   * Drops the snapshots the thread's tracked repositories took at these run ordinals. A rollback
   * reuses the ordinals, and a snapshot left behind would pass for a later turn's baseline. Most
   * have no checkpoint record, so they are found by ordinal. A failure is logged, not raised.
   */
  readonly discardRepositorySnapshots: (input: {
    readonly rootScope: OrchestrationV2CheckpointScope;
    readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">;
    readonly ordinals: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
}

export class CheckpointServiceV2 extends Context.Service<
  CheckpointServiceV2,
  CheckpointServiceV2Shape
>()("t3/orchestration-v2/CheckpointService/CheckpointServiceV2") {}

const refKey = Effect.fnUntraced(function* (value: string) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(value))
    .pipe(Effect.orDie);
  return Hex.encode(digest).slice(0, 32);
});

const scopeRef = Effect.fnUntraced(function* (scopeId: CheckpointScopeId, name: string) {
  const scopeKey = yield* refKey(scopeId);
  return CheckpointRef.make(`${CHECKPOINT_REFS_PREFIX}/${Base64Url.encode(scopeKey)}/${name}`);
});

// Marks a turn whose start was over the size limit; its capture can follow a restart.
// Storage cleanup knows the name: a mark left behind would keep a deleted thread's snapshot.
const refusedStartRef = (scopeId: CheckpointScopeId, turnOrdinal: number) =>
  scopeRef(scopeId, `ordinal/${turnOrdinal}-refused-start`);

export const checkpointRefForScopeOrdinal = Effect.fn("checkpointRefForScopeOrdinal")(
  (input: { readonly scopeId: CheckpointScopeId; readonly ordinalWithinScope: number }) =>
    scopeRef(input.scopeId, `ordinal/${input.ordinalWithinScope}`),
);

function checkpointIdForScopeOrdinal(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  input: {
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
  },
) {
  return idAllocator.allocate.checkpoint({
    checkpointScopeId: input.scopeId,
    name: String(input.ordinalWithinScope),
  });
}

const makeRootRunScope = Effect.fn("CheckpointService.makeRootRunScope")(function* (input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly cwd: string;
  readonly createdAt: DateTime.Utc;
}) {
  const scopeId = yield* input.idAllocator.allocate.checkpointScope({
    threadId: input.threadId,
    name: ROOT_CHECKPOINT_SCOPE_NAME,
  });
  return {
    id: scopeId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.rootNodeId,
    parentScopeId: null,
    providerThreadId: input.providerThreadId,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: input.cwd,
    createdAt: input.createdAt,
  } satisfies OrchestrationV2CheckpointScope;
});

function makeCheckpoint(input: {
  readonly id: CheckpointId;
  readonly scope: OrchestrationV2CheckpointScope;
  readonly runId: RunId | null;
  readonly nodeId: NodeId;
  readonly parentCheckpointId: CheckpointId | null;
  readonly ordinalWithinScope: number;
  readonly appRunOrdinal: number | null;
  readonly ref: CheckpointRef;
  readonly startRef?: CheckpointRef | undefined;
  readonly status: OrchestrationV2Checkpoint["status"];
  readonly files: OrchestrationV2Checkpoint["files"];
  readonly capturedAt: DateTime.Utc;
}): OrchestrationV2Checkpoint {
  return {
    id: input.id,
    threadId: input.scope.threadId,
    scopeId: input.scope.id,
    runId: input.runId,
    nodeId: input.nodeId,
    parentCheckpointId: input.parentCheckpointId,
    ordinalWithinScope: input.ordinalWithinScope,
    appRunOrdinal: input.appRunOrdinal,
    ref: input.ref,
    ...(input.startRef === undefined ? {} : { startRef: input.startRef }),
    status: input.status,
    files: input.files,
    capturedAt: input.capturedAt,
  };
}

export const layer: Layer.Layer<
  CheckpointServiceV2,
  never,
  | CheckpointStore.CheckpointStore
  | Digest.Digest
  | IdAllocator.IdAllocatorV2
  | WorkspaceFolders.WorkspaceFolders
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effect(
  CheckpointServiceV2,
  Effect.gen(function* () {
    const checkpointStore = yield* CheckpointStore.CheckpointStore;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Digest.Digest;
    const checkpointRefFor = (input: Parameters<typeof checkpointRefForScopeOrdinal>[0]) =>
      checkpointRefForScopeOrdinal(input).pipe(Effect.provideService(Digest.Digest, crypto));
    /** A turn's own starting snapshot, taken when the checkpoint before it is from another folder. */
    const startRefFor = (input: Parameters<typeof checkpointRefForScopeOrdinal>[0]) =>
      scopeRef(input.scopeId, `ordinal/${input.ordinalWithinScope}-start`).pipe(
        Effect.provideService(Digest.Digest, crypto),
      );
    const refusedStartRefFor = (scopeId: CheckpointScopeId, turnOrdinal: number) =>
      refusedStartRef(scopeId, turnOrdinal).pipe(Effect.provideService(Digest.Digest, crypto));
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const workspaceLocks = yield* KeyedLock.make<string>();
    const withWorkspaceLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
      workspaceLocks.withLock(cwd, effect);

    const captureTimeouts = yield* Cache.make<string, number>({
      capacity: 128,
      lookup: () => Effect.succeed(0),
    });
    // Unlike the streak, a success never rewinds the count, so a waiter can order outcomes. A
    // baseline running out of its short budget is not a post-turn capture timing out.
    const lastCaptures = new Map<string, { readonly count: number; readonly timedOut: boolean }>();
    const noteCapture = (cwd: string, timedOut: boolean) =>
      Effect.sync(() => {
        lastCaptures.set(cwd, { count: (lastCaptures.get(cwd)?.count ?? 0) + 1, timedOut });
      });
    const capturesSoFar = (cwd: string) => lastCaptures.get(cwd)?.count ?? 0;
    const withCaptureLock = Effect.fn("CheckpointService.withCaptureLock")(function* <A, E, R>(
      cwd: string,
      capturesBeforeLock: number | undefined,
      effect: (capturesBeforeLock: number) => Effect.Effect<A, E, R>,
    ) {
      return yield* withWorkspaceLock(cwd, effect(capturesBeforeLock ?? capturesSoFar(cwd)));
    });
    // Leave slots for interactive Git. If both writers are busy, a later turn can try again.
    const preparations = yield* FiberMap.make<string>();
    const writers = yield* Semaphore.make(2);
    // If even the long add fails, or hashing alone exceeds the deadline, repeating it
    // just rewrites the same data. Only a real capture earns another attempt. Per
    // scope, whether it was over the size limit, which a capture that times out never measures:
    // that ends the scope's attempts only, as another may save its first checkpoint at any size.
    const preparationAttempts = yield* Cache.make<string, ReadonlyMap<string, boolean>>({
      capacity: 128,
      lookup: () => Effect.succeed(new Map()),
    });
    const refScope = (checkpointRef: CheckpointRef) =>
      checkpointRef.slice(0, checkpointRef.lastIndexOf("/"));
    const prepareObjects = Effect.fn("CheckpointService.prepareObjects")(function* (
      cwd: string,
      scope: string,
      prepare: Effect.Effect<void, CheckpointStoreError>,
    ) {
      const attempts = yield* Cache.get(preparationAttempts, cwd);
      if (attempts.has(scope) || [...attempts.values()].includes(false)) return;
      yield* FiberMap.run(
        preparations,
        cwd,
        Cache.set(preparationAttempts, cwd, new Map(attempts).set(scope, false)).pipe(
          Effect.andThen(prepare),
          Effect.tapErrorTag("VcsCheckpointSizeLimitError", () =>
            Cache.set(preparationAttempts, cwd, new Map(attempts).set(scope, true)),
          ),
          // Also bound waits for process permits and publication after the five-minute add.
          Effect.timeout("6 minutes"),
          Effect.onInterrupt(() => Cache.invalidate(preparationAttempts, cwd)),
          Effect.tap(() => Cache.invalidate(captureTimeouts, cwd)),
          Effect.catch((error) =>
            Effect.logWarning("Checkpoint object preparation failed", { errorTag: error._tag }),
          ),
          writers.withPermitsIfAvailable(1),
        ),
        { onlyIfMissing: true },
      );
    });

    // Both callers hold the workspace lock; only a full post-turn staging timeout starts preparation.
    const captureWorkspaceCheckpoint = Effect.fn("CheckpointService.captureWorkspaceCheckpoint")(
      function* (
        input: CheckpointStore.CaptureCheckpointInput,
        /** For a turn's start: run when it is over the size limit, within the start's budget. */
        onStartRefused?: Effect.Effect<void>,
      ) {
        const baseline = onStartRefused !== undefined;
        let prepare: Effect.Effect<void, CheckpointStoreError> | undefined;
        const capture = checkpointStore.captureCheckpoint(
          baseline
            ? input
            : {
                ...input,
                onStagingTimeout: (job) => {
                  prepare = job;
                },
              },
        );
        const bounded: Effect.Effect<
          CheckpointStore.CheckpointRange | null,
          CheckpointStoreError | Cause.TimeoutError
        > = baseline
          ? capture.pipe(
              Effect.tapErrorTag("VcsCheckpointSizeLimitError", () => onStartRefused),
              Effect.timeout(BASELINE_CAPTURE_BUDGET),
            )
          : capture;
        return yield* bounded.pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              yield* Cache.invalidate(captureTimeouts, input.cwd);
              yield* Cache.invalidate(preparationAttempts, input.cwd);
              yield* noteCapture(input.cwd, false);
            }),
          ),
          Effect.tapError((error) =>
            error._tag === "VcsProcessTimeoutError" || error._tag === "TimeoutError"
              ? Effect.gen(function* () {
                  const previous = yield* Cache.get(captureTimeouts, input.cwd);
                  yield* Cache.set(captureTimeouts, input.cwd, previous + 1);
                  yield* noteCapture(input.cwd, !baseline);
                  if (prepare)
                    yield* prepareObjects(input.cwd, refScope(input.checkpointRef), prepare);
                })
              : Effect.andThen(
                  Cache.invalidate(captureTimeouts, input.cwd),
                  noteCapture(input.cwd, false),
                ),
          ),
        );
      },
    );

    // A failed probe is an operational error, not proof that the workspace has no repository.
    const probeRepository = (scope: OrchestrationV2CheckpointScope) =>
      checkpointStore.isGitRepository(scope.cwd).pipe(
        Effect.map((isRepository) =>
          isRepository ? ("repository" as const) : ("missing" as const),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration V2 checkpoint repository probe failed", {
            scopeId: scope.id,
            cause: String(cause),
          }).pipe(Effect.as("error" as const)),
        ),
      );

    // Scopes whose last capture was over the size limit, with the folder it was in. Their turns there
    // start without a snapshot: the folder would be staged in full only to be refused again, with the
    // provider waiting on it.
    const oversizedScopes = new Map<CheckpointScopeId, string>();
    const isOversized = ({ id, cwd }: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">) =>
      oversizedScopes.get(id) === cwd;
    // Each scope's last captured checkpoint, where the size limit left it or its start unsaved.
    const sizeLimitHits = new Map<CheckpointScopeId, CheckpointId>();
    const markRefusedStart = Effect.fn("CheckpointService.markRefusedStart")(
      function* (input: {
        readonly scope: OrchestrationV2CheckpointScope;
        readonly ordinalWithinScope: number;
      }) {
        yield* checkpointStore.markCheckpointScope({
          cwd: input.scope.cwd,
          checkpointRef: yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          }),
          markRef: yield* refusedStartRefFor(input.scope.id, input.ordinalWithinScope + 1),
        });
      },
      Effect.timeout(BASELINE_CAPTURE_BUDGET),
      Effect.ignore({ log: true }),
    );

    // What this process knows of each repository scope's folder as of a run ordinal. With
    // `cleanHead` the folder matched that commit exactly, and no snapshot ref need exist until a
    // turn changes it; null means the ordinal's ref holds its state. Unknown after a restart, and
    // once the scope is in another folder.
    const repositoryStates = new Map<
      CheckpointScopeId,
      {
        readonly cwd: string;
        readonly ordinal: number;
        readonly cleanHead: string | null;
        /**
         * The ordinal's ref is from another folder; the next turn's start ref holds the state.
         * Absent when a clean folder left that unchecked.
         */
        readonly moved?: boolean | undefined;
        /** Epoch seconds. */
        readonly seenAt: number;
      }
    >();
    const knownRepositoryState = (
      { id, cwd }: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">,
      ordinal: number,
    ) => {
      const state = repositoryStates.get(id);
      return state?.cwd === cwd && state.ordinal === ordinal ? state : undefined;
    };
    const noteRepositoryState = Effect.fnUntraced(function* (
      { id, cwd }: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">,
      state: {
        readonly ordinal: number;
        readonly cleanHead: string | null;
        readonly moved?: boolean | undefined;
      },
    ) {
      const seenAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      repositoryStates.set(id, { ...state, cwd, seenAt });
    });

    const skipBaselineAfterRepeatedTimeouts = Effect.fnUntraced(function* (input: {
      readonly scope: OrchestrationV2CheckpointScope;
      readonly ordinalWithinScope: number;
    }) {
      if (isOversized(input.scope)) {
        yield* markRefusedStart(input);
        return true;
      }
      if (yield* FiberMap.has(preparations, input.scope.cwd)) return true;
      const timeouts = yield* Cache.getOption(captureTimeouts, input.scope.cwd);
      if (Option.isNone(timeouts) || timeouts.value < 2) return false;
      yield* Effect.logWarning(
        "orchestration V2 checkpoint baseline skipped after repeated capture timeouts",
        { scopeId: input.scope.id, ordinalWithinScope: input.ordinalWithinScope },
      );
      return true;
    });

    // An older checkpoint that nothing places here counts as another folder's.
    const placeCheckpoint = Effect.fnUntraced(function* (input: {
      readonly cwd: string;
      readonly checkpointRef: CheckpointRef;
      readonly ordinalWithinScope: number;
      readonly ranHere: RanHere | undefined;
    }) {
      const { cwd, checkpointRef } = input;
      const origin = yield* checkpointStore.checkpointOrigin({ cwd, checkpointRef });
      if (origin !== "unrecorded") return origin;
      if (input.ranHere !== undefined && (yield* input.ranHere(input.ordinalWithinScope))) {
        return "here";
      }
      return (yield* checkpointStore.isCheckpointFromElsewhere({ cwd, checkpointRef }))
        ? "elsewhere"
        : "here";
    });
    const placeBaseline = (input: Parameters<typeof placeCheckpoint>[0]) =>
      placeCheckpoint(input).pipe(
        Effect.timeoutOrElse({
          duration: BASELINE_CAPTURE_BUDGET,
          orElse: () => Effect.succeed("elsewhere" as const),
        }),
      );

    // Whether a turn after a checkpoint that names no folder began in another one. Its start decided
    // that, and then left its own snapshot, or a mark when that was over the size limit.
    const startedApart = Effect.fnUntraced(
      function* (
        { id, cwd }: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">,
        turnOrdinal: number,
        startRef: CheckpointRef,
      ) {
        const origin = yield* checkpointStore.checkpointOrigin({ cwd, checkpointRef: startRef });
        if (origin === "here") return true;
        const checkpointRef = yield* refusedStartRefFor(id, turnOrdinal);
        return yield* checkpointStore.hasCheckpointRef({ cwd, checkpointRef });
      },
      Effect.orElseSucceed(() => false),
    );

    // Whether the turn after an ordinal began in another folder, kept until its capture so that one
    // asks Git only after a restart.
    const turnStarts = new Map<
      CheckpointScopeId,
      { readonly cwd: string; readonly ordinal: number; readonly moved: boolean }
    >();
    const turnStartedElsewhere = Effect.fnUntraced(function* (
      { id, cwd }: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">,
      previous: { readonly ordinal: number; readonly ref: CheckpointRef },
      startRef: CheckpointRef,
    ) {
      const known = turnStarts.get(id);
      if (known?.cwd === cwd && known.ordinal === previous.ordinal) {
        turnStarts.delete(id);
        return known.moved;
      }
      return yield* Effect.gen(function* () {
        const origin = yield* checkpointStore.checkpointOrigin({
          cwd,
          checkpointRef: previous.ref,
        });
        if (origin !== "unrecorded") return origin === "elsewhere";
        return yield* startedApart({ id, cwd }, previous.ordinal + 1, startRef);
      }).pipe(Effect.orElseSucceed(() => false));
    });

    const captureScopeBaselineLocked = (input: {
      readonly scope: OrchestrationV2CheckpointScope;
      readonly ordinalWithinScope: number;
      readonly sourceOrdinalWithinScope?: number | undefined;
      readonly excludePaths: ReadonlyArray<string> | undefined;
      readonly ranHere?: RanHere | undefined;
    }) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          if (!(yield* checkpointStore.isGitRepository(input.scope.cwd))) {
            return;
          }

          const { cwd, id } = input.scope;
          const ordinal = input.ordinalWithinScope;
          const previousRef = yield* checkpointRefFor({ scopeId: id, ordinalWithinScope: ordinal });
          const origin = yield* placeBaseline({
            cwd,
            checkpointRef: previousRef,
            ordinalWithinScope: ordinal,
            ranHere: input.ranHere,
          });
          const moved = origin === "elsewhere";
          turnStarts.set(id, { cwd, ordinal, moved });
          if (origin !== "none" && !moved) return;
          const checkpointRef = moved
            ? yield* startRefFor({ scopeId: id, ordinalWithinScope: ordinal + 1 })
            : previousRef;
          if (
            moved &&
            (yield* checkpointStore.checkpointOrigin({ cwd, checkpointRef })) === "here"
          ) {
            return;
          }
          const copied =
            !moved &&
            input.sourceOrdinalWithinScope !== undefined &&
            (yield* checkpointStore
              .copyCheckpointRef({
                cwd: input.scope.cwd,
                fromCheckpointRef: yield* checkpointRefFor({
                  scopeId: input.scope.id,
                  ordinalWithinScope: input.sourceOrdinalWithinScope,
                }),
                toCheckpointRef: checkpointRef,
              })
              .pipe(
                Effect.timeout(BASELINE_CAPTURE_BUDGET),
                Effect.orElseSucceed(() => false),
              ));
          if (copied) return;

          if (yield* skipBaselineAfterRepeatedTimeouts(input)) return;

          yield* captureWorkspaceCheckpoint(
            {
              cwd: input.scope.cwd,
              checkpointRef,
              ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
            },
            markRefusedStart(input),
          ).pipe(
            Effect.catchTags({
              VcsUnsupportedOperationError: () => Effect.void,
            }),
          );
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointBaselineCaptureError({
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
              cause,
            }),
        ),
      );

    // With no ref to copy, the skip needs no lock: waiting on another thread's capture only to
    // learn it would hold this turn start for that capture's whole timeout.
    const captureScopeBaseline = Effect.fnUntraced(function* (
      input: Parameters<typeof captureScopeBaselineLocked>[0],
    ) {
      if (
        input.sourceOrdinalWithinScope === undefined &&
        (yield* skipBaselineAfterRepeatedTimeouts(input))
      ) {
        return;
      }
      return yield* captureScopeBaselineLocked(input);
    });

    // A clean repository is only noted, which costs one status. One with uncommitted work is
    // snapshotted now, before the turn can change it.
    const noteRepositoryBaseline = (input: {
      readonly scope: OrchestrationV2CheckpointScope;
      readonly ordinalWithinScope: number;
      readonly excludePaths: ReadonlyArray<string> | undefined;
      readonly ranHere: RanHere | undefined;
    }) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          const { cwd, id } = input.scope;
          // Usually the state its last run ended with, so most turns start without asking Git.
          if (knownRepositoryState(input.scope, input.ordinalWithinScope) !== undefined) return;
          const cleanHead = yield* checkpointStore.resolveCleanHead(cwd);
          let moved: boolean | undefined;
          if (cleanHead === null) {
            let checkpointRef = yield* checkpointRefFor({
              scopeId: id,
              ordinalWithinScope: input.ordinalWithinScope,
            });
            if (isOversized(input.scope)) return yield* markRefusedStart(input);
            if (yield* FiberMap.has(preparations, cwd)) return;
            let origin: Effect.Success<ReturnType<typeof checkpointStore.checkpointOrigin>> =
              yield* placeBaseline({
                cwd,
                checkpointRef,
                ordinalWithinScope: input.ordinalWithinScope,
                ranHere: input.ranHere,
              });
            moved = origin === "elsewhere";
            if (moved) {
              checkpointRef = yield* startRefFor({
                scopeId: id,
                ordinalWithinScope: input.ordinalWithinScope + 1,
              });
              origin = yield* checkpointStore.checkpointOrigin({ cwd, checkpointRef });
            }
            if (origin === "none" || origin === "elsewhere") {
              yield* checkpointStore
                .captureCheckpoint({
                  cwd,
                  checkpointRef,
                  ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
                })
                .pipe(
                  Effect.tapErrorTag("VcsCheckpointSizeLimitError", () =>
                    Effect.andThen(
                      Effect.sync(() => oversizedScopes.set(id, cwd)),
                      markRefusedStart(input),
                    ),
                  ),
                );
              yield* Cache.invalidate(preparationAttempts, cwd);
            }
          }
          yield* noteRepositoryState(input.scope, {
            ordinal: input.ordinalWithinScope,
            cleanHead,
            moved,
          });
        }),
      );

    const materializeBaselineCheckpoint: CheckpointServiceV2Shape["materializeBaselineCheckpoint"] =
      (input) =>
        withWorkspaceLock(
          input.scope.cwd,
          Effect.gen(function* () {
            const checkpointRef = yield* checkpointRefFor({
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
            });
            const checkpointId = yield* checkpointIdForScopeOrdinal(idAllocator, {
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
            });
            const repository =
              input.forceMissing === true ? "missing" : yield* probeRepository(input.scope);
            const status =
              repository === "repository"
                ? yield* checkpointStore
                    .hasCheckpointRef({
                      cwd: input.scope.cwd,
                      checkpointRef,
                    })
                    .pipe(
                      Effect.map((exists) => (exists ? ("ready" as const) : ("missing" as const))),
                      Effect.catch((cause) =>
                        Effect.logWarning("orchestration V2 baseline ref lookup failed", {
                          scopeId: input.scope.id,
                          checkpointRef,
                          cause: String(cause),
                        }).pipe(Effect.as("error" as const)),
                      ),
                    )
                : repository;
            return makeCheckpoint({
              id: checkpointId,
              scope: input.scope,
              runId: null,
              nodeId: input.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: input.ordinalWithinScope,
              appRunOrdinal: null,
              ref: checkpointRef,
              status,
              files: [],
              capturedAt: input.capturedAt,
            });
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointCaptureError({
                scopeId: input.scope.id,
                cause,
              }),
          ),
        );

    const captureSummarized = (
      input: Parameters<CheckpointServiceV2Shape["capture"]>[0] & {
        /** The commit a clean folder matches, which then needs no staging to snapshot. */
        readonly cleanHead?: string;
        /** Whether the turn began in another folder than the checkpoint before it, when known. */
        readonly moved?: boolean;
      },
    ) =>
      withCaptureLock(input.scope.cwd, input.capturesBeforeLock, (capturesBeforeLock) =>
        Effect.gen(function* () {
          // Only this capture's own outcome says whether the folder is over the limit now.
          oversizedScopes.delete(input.scope.id);
          const checkpointId = yield* checkpointIdForScopeOrdinal(idAllocator, {
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          sizeLimitHits.delete(input.scope.id);
          const parentCheckpointId =
            input.ordinalWithinScope > 0
              ? yield* checkpointIdForScopeOrdinal(idAllocator, {
                  scopeId: input.scope.id,
                  ordinalWithinScope: input.ordinalWithinScope - 1,
                })
              : null;
          const checkpointRef = yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const repository =
            input.forceMissing === true ? "missing" : yield* probeRepository(input.scope);
          if (repository !== "repository") {
            return {
              checkpoint: makeCheckpoint({
                id: checkpointId,
                scope: input.scope,
                runId: input.runId,
                nodeId: input.nodeId,
                parentCheckpointId,
                ordinalWithinScope: input.ordinalWithinScope,
                appRunOrdinal: input.appRunOrdinal,
                ref: checkpointRef,
                status: repository,
                files: [],
                capturedAt: input.capturedAt,
              }),
              summaryFailed: false,
            };
          }

          const previousOrdinal = Math.max(0, input.ordinalWithinScope - 1);
          const previousRef = yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: previousOrdinal,
          });
          const ownStartRef = yield* startRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const startRef =
            (input.moved ??
            (yield* turnStartedElsewhere(
              input.scope,
              { ordinal: previousOrdinal, ref: previousRef },
              ownStartRef,
            )))
              ? ownStartRef
              : undefined;
          const previousCheckpointRef = startRef ?? previousRef;

          // Threads sharing a folder queue on its lock. One that waited out another's timeout
          // would only time out again while its own queued messages wait behind it.
          const lastCapture = lastCaptures.get(input.scope.cwd);
          const skipRepeatedCapture =
            input.cleanHead === undefined &&
            ((lastCapture !== undefined &&
              lastCapture.timedOut &&
              lastCapture.count > capturesBeforeLock) ||
              (yield* FiberMap.has(preparations, input.scope.cwd)));
          // `range` is undefined when the capture did not read the previous checkpoint itself.
          type Captured = {
            readonly status: "ready" | "missing" | "error";
            readonly range?: CheckpointStore.CheckpointRange | null;
          };
          const snapshot: Effect.Effect<Captured, CheckpointStoreError | Cause.TimeoutError> =
            input.cleanHead === undefined
              ? captureWorkspaceCheckpoint({
                  cwd: input.scope.cwd,
                  checkpointRef,
                  ...(input.ordinalWithinScope > 0 ? { previousCheckpointRef } : {}),
                  ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
                }).pipe(Effect.map((range) => ({ status: "ready" as const, range })))
              : checkpointStore
                  .captureHeadCheckpoint({
                    cwd: input.scope.cwd,
                    checkpointRef,
                    head: input.cleanHead,
                  })
                  .pipe(Effect.as({ status: "ready" as const }));
          const captured: Captured = skipRepeatedCapture
            ? yield* Effect.logWarning(
                "orchestration V2 checkpoint capture skipped after a capture timed out in its folder",
                { scopeId: input.scope.id, checkpointRef },
              ).pipe(Effect.as({ status: "error" as const }))
            : yield* snapshot.pipe(
                Effect.tapError((error) =>
                  Effect.gen(function* () {
                    const attempts = yield* Cache.get(preparationAttempts, input.scope.cwd);
                    if (
                      error._tag === "VcsCheckpointSizeLimitError" ||
                      (error._tag === "VcsProcessTimeoutError" &&
                        attempts.get(refScope(checkpointRef)) === true)
                    ) {
                      oversizedScopes.set(input.scope.id, input.scope.cwd);
                      sizeLimitHits.set(input.scope.id, checkpointId);
                    }
                  }),
                ),
                Effect.catchTags({
                  VcsUnsupportedOperationError: () =>
                    Effect.succeed({ status: "missing" as const }),
                }),
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration V2 checkpoint capture failed", {
                    scopeId: input.scope.id,
                    checkpointRef,
                    cause: String(cause),
                  }).pipe(Effect.as({ status: "error" as const })),
                ),
              );

          const noteRefusedStart = refusedStartRefFor(
            input.scope.id,
            input.ordinalWithinScope,
          ).pipe(
            Effect.flatMap((checkpointRef) =>
              checkpointStore.hasCheckpointRef({ cwd: input.scope.cwd, checkpointRef }),
            ),
            Effect.map((refused) => {
              if (refused) sizeLimitHits.set(input.scope.id, checkpointId);
            }),
            Effect.ignore,
          );

          if (captured.status !== "ready") {
            const startSaved = yield* checkpointStore
              .hasCheckpointRef({
                cwd: input.scope.cwd,
                checkpointRef: previousCheckpointRef,
              })
              .pipe(Effect.orElseSucceed(() => true));
            if (!startSaved) yield* noteRefusedStart;
            return {
              checkpoint: makeCheckpoint({
                id: checkpointId,
                scope: input.scope,
                runId: input.runId,
                nodeId: input.nodeId,
                parentCheckpointId,
                ordinalWithinScope: input.ordinalWithinScope,
                appRunOrdinal: input.appRunOrdinal,
                ref: checkpointRef,
                startRef,
                status: captured.status,
                files: [],
                capturedAt: input.capturedAt,
              }),
              summaryFailed: false,
            };
          }

          const { range } = captured;
          const previousExists =
            range !== undefined
              ? range !== null
              : yield* checkpointStore
                  .hasCheckpointRef({
                    cwd: input.scope.cwd,
                    checkpointRef: previousCheckpointRef,
                  })
                  .pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("orchestration V2 previous checkpoint ref lookup failed", {
                        scopeId: input.scope.id,
                        checkpointRef: previousCheckpointRef,
                        cause: String(cause),
                      }).pipe(Effect.as(false)),
                    ),
                  );
          if (!previousExists) yield* noteRefusedStart;
          const refs = {
            cwd: input.scope.cwd,
            fromCheckpointRef: previousCheckpointRef,
            toCheckpointRef: checkpointRef,
            ...(range === undefined || range === null ? {} : { range }),
          };
          // A pull or rebase can change thousands of files the turn did not write.
          const files =
            !previousExists || range?.unchanged === true
              ? []
              : yield* Effect.all([
                  checkpointStore.diffCheckpoints({
                    ...refs,
                    fallbackFromToHead: false,
                    ignoreWhitespace: false,
                    format: "numstat",
                    // An earlier checkpoint can predate a nested folder getting its own scope.
                    ...(input.excludePaths === undefined
                      ? {}
                      : { excludePaths: input.excludePaths }),
                  }),
                  checkpointStore.listAuthoredPaths(refs).pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("orchestration V2 checkpoint authored paths failed", {
                        scopeId: input.scope.id,
                        checkpointRef,
                        cause: String(cause),
                      }).pipe(Effect.as(null)),
                    ),
                  ),
                ]).pipe(
                  Effect.map(([diff, authoredPaths]) =>
                    parseTurnDiffFilesFromNumstat(diff)
                      .filter((file) => !isGitImport(file, authoredPaths))
                      .map((file) => ({
                        path: file.path,
                        kind: "modified",
                        additions: file.additions,
                        deletions: file.deletions,
                      })),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration V2 checkpoint diff summary failed", {
                      scopeId: input.scope.id,
                      checkpointRef,
                      cause: String(cause),
                    }).pipe(Effect.as(null)),
                  ),
                );

          return {
            checkpoint: makeCheckpoint({
              id: checkpointId,
              scope: input.scope,
              runId: input.runId,
              nodeId: input.nodeId,
              parentCheckpointId,
              ordinalWithinScope: input.ordinalWithinScope,
              appRunOrdinal: input.appRunOrdinal,
              ref: checkpointRef,
              startRef,
              status: "ready",
              files: files ?? [],
              capturedAt: input.capturedAt,
            }),
            summaryFailed: files === null,
          };
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointCaptureError({
              scopeId: input.scope.id,
              cause,
            }),
        ),
      );

    const capture = (input: Parameters<typeof captureSummarized>[0]) =>
      captureSummarized(input).pipe(Effect.map((captured) => captured.checkpoint));

    const resolveNestedScopePaths: CheckpointServiceV2Shape["nestedScopePaths"] = (scopes) =>
      nestedScopePaths(scopes).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

    const restoreTargetFailed = (target: CheckpointRestoreTarget, cause: unknown) =>
      isCheckpointRestoreError(cause)
        ? Effect.succeed(cause)
        : Effect.map(
            checkpointIdForScopeOrdinal(idAllocator, {
              scopeId: target.scope.id,
              ordinalWithinScope: target.checkpoint.ordinalWithinScope,
            }),
            (checkpointId) =>
              new CheckpointRestoreError({ scopeId: target.scope.id, checkpointId, cause }),
          );

    const requireSnapshots = Effect.fnUntraced(function* (
      targets: ReadonlyArray<CheckpointRestoreTarget>,
    ) {
      for (const target of targets) {
        if (target.checkpoint.status !== "ready") {
          return yield* Effect.flip(
            restoreTargetFailed(target, `Checkpoint status is ${target.checkpoint.status}.`),
          );
        }
      }
      yield* Effect.forEach(
        targets,
        (target) =>
          checkpointStore
            .hasCheckpointRef({ cwd: target.scope.cwd, checkpointRef: target.checkpoint.ref })
            .pipe(
              Effect.flatMap((exists) =>
                exists ? Effect.void : Effect.fail("Checkpoint ref is unavailable."),
              ),
              Effect.catch((cause) => Effect.flip(restoreTargetFailed(target, cause))),
            ),
        { concurrency: REPOSITORY_SCOPE_CONCURRENCY, discard: true },
      );
    });

    const validateRestore: CheckpointServiceV2Shape["validateRestore"] = Effect.fn(
      "CheckpointService.validateRestore",
    )(function* (input) {
      yield* requireSnapshots(input.targets);
      yield* Effect.forEach(
        input.targets,
        (target) =>
          // Under the workspace lock, so T3's own Git work in the folder is not taken for another's.
          withWorkspaceLock(target.scope.cwd, checkpointStore.isIndexLocked(target.scope.cwd)).pipe(
            Effect.flatMap((locked) =>
              locked
                ? Effect.flip(
                    restoreTargetFailed(
                      target,
                      new VcsProcessExitError({
                        operation: "CheckpointService.validateRestore",
                        command: "git",
                        cwd: target.scope.cwd,
                        exitCode: 128,
                        detail: GIT_INDEX_LOCKED_DETAIL,
                      }),
                    ),
                  )
                : Effect.void,
            ),
          ),
        { concurrency: REPOSITORY_SCOPE_CONCURRENCY, discard: true },
      );
    });

    const restore: CheckpointServiceV2Shape["restore"] = Effect.fn("CheckpointService.restore")(
      function* (input) {
        const { nested } = yield* Effect.all(
          {
            validated: requireSnapshots(input.targets),
            nested: resolveNestedScopePaths(input.scopes),
          },
          { concurrency: "unbounded" },
        );
        const realPath = (cwd: string) =>
          fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
        const targetRealPaths = yield* Effect.forEach(
          input.targets,
          (target) => realPath(target.scope.cwd),
          { concurrency: REPOSITORY_SCOPE_CONCURRENCY },
        );
        // Git restores and deletes populated submodules recursively without acquiring their locks,
        // so serialize when any target sits inside (or equals) another target.
        const overlapping = targetRealPaths.some((left, index) =>
          targetRealPaths.some(
            (right, other) =>
              index !== other && (left === right || isWithinRoot(path, left, right)),
          ),
        );
        const restoreConcurrency = overlapping ? 1 : REPOSITORY_SCOPE_CONCURRENCY;
        const snapshots: Array<
          Omit<CheckpointStore.RestoreCheckpointInput, "fallbackToHead"> & {
            readonly putIndexBack: Effect.Effect<void>;
          }
        > = [];
        // Recorded before the capture, so interrupting a sibling mid-capture leaves no ref behind.
        const preRewindRefs: Array<{
          readonly cwd: string;
          readonly checkpointRef: CheckpointRef;
        }> = [];
        // A snapshot that could not be put back is the only copy of the folder's pre-rewind state.
        const unrecovered = new Set<string>();
        yield* Effect.forEach(
          input.targets,
          (target, index) =>
            withWorkspaceLock(
              target.scope.cwd,
              Effect.gen(function* () {
                // Git restores populated submodules recursively, even without a separate target.
                const targetRealPath = targetRealPaths[index]!;
                const readers = Array.from(preparations, ([cwd]) => cwd);
                for (const cwd of readers) {
                  if (
                    cwd === target.scope.cwd ||
                    isWithinRoot(path, yield* realPath(cwd), targetRealPath)
                  ) {
                    yield* FiberMap.remove(preparations, cwd);
                  }
                }
                const excludePaths = nested.get(target.scope.id);
                const folder = {
                  cwd: target.scope.cwd,
                  ...(excludePaths === undefined ? {} : { excludePaths }),
                };
                // Named for the folder: the scope can move on while an earlier folder's is kept.
                const preRewindRef = yield* refKey(targetRealPath).pipe(
                  Effect.flatMap((key) => scopeRef(target.scope.id, `ordinal/pre-rewind-${key}`)),
                  Effect.provideService(Digest.Digest, crypto),
                );
                // One an earlier failed rewind left is still the only copy of how the folder was.
                let kept = yield* checkpointStore.hasCheckpointRef({
                  cwd: target.scope.cwd,
                  checkpointRef: preRewindRef,
                });
                if (!kept) {
                  const legacyPreRewindRef = yield* scopeRef(target.scope.id, "pre-rewind").pipe(
                    Effect.provideService(Digest.Digest, crypto),
                  );
                  const legacyKept = yield* checkpointStore.hasCheckpointRef({
                    cwd: target.scope.cwd,
                    checkpointRef: legacyPreRewindRef,
                  });
                  if (legacyKept) {
                    const origin = yield* checkpointStore
                      .checkpointOrigin({
                        cwd: target.scope.cwd,
                        checkpointRef: legacyPreRewindRef,
                      })
                      .pipe(Effect.orElseSucceed(() => "none" as const));
                    yield* Effect.logWarning(
                      "Retained pre-rewind checkpoint could not be reused automatically; capturing a fresh safety copy",
                      {
                        cwd: target.scope.cwd,
                        checkpointRef: legacyPreRewindRef,
                        origin,
                      },
                    );
                  }
                }
                // Next to a kept snapshot, the index may be what the earlier attempt left behind.
                let putIndexBack: Effect.Effect<void> = Effect.void;
                let prepared: CheckpointStore.RestoreCheckpointInput["prepared"];
                preRewindRefs.push({ cwd: folder.cwd, checkpointRef: preRewindRef });
                if (!kept) {
                  const prep = yield* Effect.all(
                    {
                      putIndexBack: checkpointStore.saveIndex(folder.cwd),
                      captured: checkpointStore
                        .captureCheckpoint({
                          ...folder,
                          checkpointRef: preRewindRef,
                          anySize: true,
                        })
                        .pipe(Effect.andThen(Cache.invalidate(preparationAttempts, folder.cwd))),
                      prepared: checkpointStore.prepareRestore({
                        ...folder,
                        checkpointRef: target.checkpoint.ref,
                      }),
                    },
                    { concurrency: "unbounded" },
                  );
                  putIndexBack = prep.putIndexBack;
                  prepared = prep.prepared;
                }
                snapshots.push({ ...folder, checkpointRef: preRewindRef, putIndexBack });
                // What this process knew of the folder no longer holds.
                repositoryStates.delete(target.scope.id);
                oversizedScopes.delete(target.scope.id);
                const restored = yield* checkpointStore.restoreCheckpoint({
                  ...folder,
                  checkpointRef: target.checkpoint.ref,
                  fallbackToHead: false,
                  ...(kept ? {} : { currentCheckpointRef: preRewindRef }),
                  ...(prepared === undefined ? {} : { prepared }),
                });
                if (!restored) return yield* Effect.fail("Checkpoint ref is unavailable.");
              }),
            ).pipe(Effect.catch((cause) => Effect.flip(restoreTargetFailed(target, cause)))),
          { concurrency: restoreConcurrency, discard: true },
        ).pipe(
          Effect.onError(() =>
            Effect.forEach(
              snapshots.toReversed(),
              (snapshot) =>
                withWorkspaceLock(
                  snapshot.cwd,
                  checkpointStore
                    .restoreCheckpoint(snapshot)
                    .pipe(
                      Effect.flatMap((restored) =>
                        restored
                          ? snapshot.putIndexBack
                          : Effect.fail("Pre-rewind checkpoint ref is unavailable."),
                      ),
                    ),
                ).pipe(
                  Effect.catchCause((cause) => {
                    unrecovered.add(snapshot.checkpointRef);
                    return Effect.logWarning("A failed rewind left a folder partly restored", {
                      cwd: snapshot.cwd,
                      preRewindRef: snapshot.checkpointRef,
                      cause,
                    });
                  }),
                ),
              { discard: true },
            ),
          ),
          Effect.ensuring(
            Effect.suspend(() =>
              Effect.forEach(
                preRewindRefs.filter(({ checkpointRef }) => !unrecovered.has(checkpointRef)),
                ({ cwd, checkpointRef }) =>
                  withWorkspaceLock(
                    cwd,
                    checkpointStore.deleteCheckpointRefs({ cwd, checkpointRefs: [checkpointRef] }),
                  ).pipe(Effect.ignore),
                { concurrency: restoreConcurrency, discard: true },
              ),
            ),
          ),
        );
      },
      Effect.scoped,
    );

    const repositoryScopesIfReadable: CheckpointServiceV2Shape["repositoryScopesIfReadable"] =
      Effect.fn("CheckpointService.repositoryScopes")(
        function* (input) {
          const workspace = yield* workspaceFolders.forThread(input);
          const submodules = yield* workspaceFolders.submodules({
            ...input,
            folders: workspace.folders,
          });
          return yield* Effect.forEach(
            [...workspace.folders.filter((folder) => folder.isGitRepository), ...submodules],
            (folder) =>
              idAllocator.allocate
                .checkpointScope({
                  threadId: input.rootScope.threadId,
                  name: `repository:${folder.repositoryPath ?? folder.path}`,
                })
                .pipe(
                  Effect.map(
                    (id) =>
                      ({
                        id,
                        threadId: input.rootScope.threadId,
                        runId: input.rootScope.runId,
                        nodeId: input.rootScope.nodeId,
                        parentScopeId: input.rootScope.id,
                        providerThreadId: input.rootScope.providerThreadId,
                        kind: "manual",
                        ordinalWithinParent: 1,
                        advancesAppRunCount: false,
                        cwd: folder.path,
                        label: folder.name,
                        repositoryPath: folder.repositoryPath ?? folder.path,
                        createdAt: input.rootScope.createdAt,
                      }) satisfies OrchestrationV2CheckpointScope,
                  ),
                ),
          );
        },
        (effect, input) =>
          effect.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("orchestration V2 repository checkpoint scopes unavailable", {
                threadId: input.rootScope.threadId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      );
    const repositoryScopes: CheckpointServiceV2Shape["repositoryScopes"] = (input) =>
      repositoryScopesIfReadable(input).pipe(Effect.map((scopes) => scopes ?? []));

    const captureRepositoryBaselines = Effect.fn("CheckpointService.captureRepositoryBaselines")(
      function* (input: {
        readonly scopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
        readonly ordinalWithinScope: number;
        readonly nested: NestedScopePaths;
        readonly ranHere: RanHere | undefined;
      }) {
        const captured = yield* Effect.forEach(
          input.scopes,
          (scope) =>
            noteRepositoryBaseline({
              scope,
              ordinalWithinScope: input.ordinalWithinScope,
              excludePaths: input.nested.get(scope.id),
              ranHere: input.ranHere,
            }).pipe(
              Effect.catchTags({
                VcsUnsupportedOperationError: () => Effect.void,
              }),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration V2 repository baseline capture failed", {
                  scopeId: scope.id,
                  cause,
                }),
              ),
            ),
          { concurrency: REPOSITORY_SCOPE_CONCURRENCY, discard: true },
        ).pipe(Effect.timeoutOption(BASELINE_CAPTURE_BUDGET));
        if (Option.isNone(captured)) {
          yield* Effect.logWarning(
            "orchestration V2 repository baselines ran out of time; the rest start without one",
            { scopeCount: input.scopes.length },
          );
        }
      },
    );

    const captureRepository: CheckpointServiceV2Shape["captureRepository"] = Effect.fn(
      "CheckpointService.captureRepository",
    )(function* (input) {
      const { cwd, id } = input.scope;
      const baselineOrdinal = input.ordinalWithinScope - 1;
      const wasOversized = isOversized(input.scope);
      const capturesBeforeLock = capturesSoFar(cwd);
      const start = yield* withWorkspaceLock(
        cwd,
        Effect.gen(function* () {
          const cleanHead = yield* checkpointStore
            .resolveCleanHead(cwd)
            .pipe(Effect.orElseSucceed(() => null));
          const known = knownRepositoryState(input.scope, baselineOrdinal);
          const cleanAtStart = known?.cleanHead ?? null;
          const unchanged = { changed: false as const, cleanHead, unknownStart: false };
          if (cleanHead !== null && cleanAtStart === cleanHead) return unchanged;
          const startRef = yield* startRefFor({
            scopeId: id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          let moved = known?.moved === true;
          let baselineRef = moved
            ? startRef
            : yield* checkpointRefFor({ scopeId: id, ordinalWithinScope: baselineOrdinal });
          const originOf = (checkpointRef: CheckpointRef) =>
            checkpointStore
              .checkpointOrigin({ cwd, checkpointRef })
              .pipe(Effect.orElseSucceed(() => "none" as const));
          let origin = yield* originOf(baselineRef);
          // A clean start is its commit wherever the older ref is from, so nothing has to place that.
          const startsApart =
            origin === "elsewhere" ||
            (origin === "unrecorded" &&
              (cleanAtStart !== null ||
                (known === undefined &&
                  (yield* startedApart(input.scope, input.ordinalWithinScope, startRef)))));
          if (!moved && startsApart) {
            moved = true;
            baselineRef = startRef;
            origin = yield* originOf(startRef);
          }
          // Uncommitted work the turn left alone is the baseline's snapshot again, so its ref is
          // copied instead of every file being staged, but only after moved-folder detection has
          // established that no start reference needs to be persisted.
          if (
            cleanHead === null &&
            cleanAtStart === null &&
            !moved &&
            (yield* checkpointStore
              .copyCheckpointRefIfUnchanged({
                cwd,
                fromCheckpointRef: baselineRef,
                toCheckpointRef: yield* checkpointRefFor({
                  scopeId: id,
                  ordinalWithinScope: input.ordinalWithinScope,
                }),
                ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
              })
              .pipe(Effect.orElseSucceed(() => false)))
          ) {
            return unchanged;
          }
          const startSaved = origin !== "none" && origin !== "elsewhere";
          // The turn before this one was recorded without its snapshot, or this one started without
          // one. Such a turn is always recorded: a rewind reads no record as no change, and would
          // restore a later turn's files. The record outlives a restart and a retry; the set doesn't.
          let unknownStart =
            wasOversized || (input.baselineRecorded && !startSaved && cleanAtStart === null);
          if (!startSaved) {
            // The turn started on a clean folder; its snapshot was left until one was needed.
            if (known !== undefined && cleanAtStart !== null) {
              yield* checkpointStore
                .captureHeadCheckpoint({
                  cwd,
                  checkpointRef: baselineRef,
                  head: cleanAtStart,
                  seenAt: known.seenAt,
                })
                .pipe(Effect.ignore);
            } else if (cleanHead !== null && !unknownStart) {
              // How the turn started is unknown and nothing is uncommitted: nothing to show,
              // unless its start was refused before a restart or an earlier try at this capture.
              unknownStart = yield* checkpointStore
                .hasCheckpointRef({
                  cwd,
                  checkpointRef: yield* refusedStartRefFor(id, input.ordinalWithinScope),
                })
                .pipe(Effect.orElseSucceed(() => true));
              if (!unknownStart) return unchanged;
            }
          }
          return { changed: true as const, cleanHead, moved, unknownStart };
        }),
      );
      const settled = { ordinal: input.ordinalWithinScope, cleanHead: start.cleanHead };
      if (!start.changed) {
        yield* noteRepositoryState(input.scope, settled);
        return Option.none();
      }
      const baseline = input.baselineRecorded
        ? null
        : yield* materializeBaselineCheckpoint({
            scope: input.scope,
            ordinalWithinScope: baselineOrdinal,
            nodeId: input.nodeId,
            capturedAt: input.baselineCapturedAt,
          });
      const { checkpoint, summaryFailed } = yield* captureSummarized({
        scope: input.scope,
        runId: input.runId,
        nodeId: input.nodeId,
        ordinalWithinScope: input.ordinalWithinScope,
        appRunOrdinal: null,
        capturedAt: input.capturedAt,
        capturesBeforeLock,
        moved: start.moved,
        ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
        ...(start.cleanHead === null ? {} : { cleanHead: start.cleanHead }),
      });
      if (checkpoint.status !== "ready") {
        repositoryStates.delete(id);
        return Option.some({ baseline, checkpoint });
      }
      yield* noteRepositoryState(input.scope, settled);
      // A pull or a commit of what was already there moves the snapshot and lists no file.
      return !start.unknownStart &&
        !summaryFailed &&
        checkpoint.startRef === undefined &&
        checkpoint.files.length === 0 &&
        (baseline === null || baseline.status === "ready")
        ? Option.none()
        : Option.some({ baseline, checkpoint });
    });

    const discardRepositorySnapshots: CheckpointServiceV2Shape["discardRepositorySnapshots"] =
      Effect.fn("CheckpointService.discardRepositorySnapshots")(function* (input) {
        if (input.ordinals.length === 0) return;
        const repositories = yield* repositoryScopes({
          rootScope: input.rootScope,
          ...input.thread,
        });
        yield* Effect.forEach(
          repositories,
          (scope) =>
            withWorkspaceLock(
              scope.cwd,
              Effect.gen(function* () {
                repositoryStates.delete(scope.id);
                oversizedScopes.delete(scope.id);
                yield* checkpointStore.deleteCheckpointRefs({
                  cwd: scope.cwd,
                  checkpointRefs: (yield* Effect.forEach(input.ordinals, (ordinalWithinScope) =>
                    Effect.all([
                      checkpointRefFor({ scopeId: scope.id, ordinalWithinScope }),
                      startRefFor({ scopeId: scope.id, ordinalWithinScope }),
                      refusedStartRefFor(scope.id, ordinalWithinScope),
                    ]),
                  )).flat(),
                });
              }),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration V2 stale repository snapshots kept", {
                  scopeId: scope.id,
                  cause: String(cause),
                }),
              ),
            ),
          { concurrency: REPOSITORY_SCOPE_CONCURRENCY, discard: true },
        );
      });

    const captureBaseline: CheckpointServiceV2Shape["captureBaseline"] = Effect.fn(
      "CheckpointService.captureBaseline",
    )(function* (input) {
      const repositories =
        input.thread === undefined
          ? []
          : yield* repositoryScopes({ rootScope: input.scope, ...input.thread });
      if (repositories.length === 0) {
        return yield* captureScopeBaseline({ ...input, excludePaths: undefined });
      }
      const nested = yield* resolveNestedScopePaths([input.scope, ...repositories]);
      // Side by side, so the repositories add no wait of their own; the thread folder's failure
      // is still the caller's to report once they have had their turn.
      const [root] = yield* Effect.all(
        [
          Effect.exit(captureScopeBaseline({ ...input, excludePaths: nested.get(input.scope.id) })),
          captureRepositoryBaselines({
            scopes: repositories,
            ordinalWithinScope: input.ordinalWithinScope,
            nested,
            ranHere: input.ranHere,
          }),
        ],
        { concurrency: 2 },
      );
      if (Exit.isFailure(root)) return yield* Effect.failCause(root.cause);
    });

    const deleteStaleRefs: CheckpointServiceV2Shape["deleteStaleRefs"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          const marks = yield* Effect.forEach(input.checkpoints, (checkpoint) =>
            refusedStartRefFor(checkpoint.scopeId, checkpoint.ordinalWithinScope),
          );
          yield* checkpointStore.deleteCheckpointRefs({
            cwd: input.scope.cwd,
            checkpointRefs: [
              ...input.checkpoints.flatMap(({ ref, startRef }) =>
                startRef === undefined ? [ref] : [ref, startRef],
              ),
              ...marks,
            ],
          });
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointDeleteStaleRefsError({
              scopeId: input.scope.id,
              checkpointIds: input.checkpoints.map((checkpoint) => checkpoint.id),
              cause,
            }),
        ),
      );

    return CheckpointServiceV2.of({
      prepareRootRunScope: (input) =>
        makeRootRunScope({ ...input, idAllocator }).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointRootScopePrepareError({
                threadId: input.threadId,
                runId: input.runId,
                cause,
              }),
          ),
        ),
      repositoryScopes,
      repositoryScopesIfReadable,
      nestedScopePaths: resolveNestedScopePaths,
      captureBaseline,
      materializeBaselineCheckpoint,
      capture,
      capturesSoFar: (cwd: string) => Effect.sync(() => capturesSoFar(cwd)),
      hitSizeLimit: ({ id, scopeId }) => Effect.sync(() => sizeLimitHits.get(scopeId) === id),
      captureRepository,
      isFromElsewhere: ({ scope, checkpoint, ranHere }) =>
        placeCheckpoint({
          cwd: scope.cwd,
          checkpointRef: checkpoint.ref,
          ordinalWithinScope: checkpoint.ordinalWithinScope,
          ranHere,
        }).pipe(Effect.map((origin) => origin !== "here")),
      validateRestore,
      restore,
      deleteStaleRefs,
      discardRepositorySnapshots,
    } satisfies CheckpointServiceV2Shape);
  }),
);
