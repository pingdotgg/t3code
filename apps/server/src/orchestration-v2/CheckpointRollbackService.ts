import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScopedRestore,
  type OrchestrationV2CheckpointRollbackBlockedReason,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PreviewCheckpointRollbackInput,
  type OrchestrationV2PreviewCheckpointRollbackResult,
  type OrchestrationV2PreviewCheckpointRollbackScope,
  type OrchestrationV2Run,
  ProviderThreadId,
  repositoryRewindCheckpoint,
  ThreadId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  ACTIVE_WORKSPACE_WRITER_MESSAGE,
  hasActiveWorkspaceWriter,
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { SCOPED_RESTORE_STALE_DETAIL } from "../checkpointing/CheckpointStore.ts";
import {
  CheckpointRestoreError,
  CheckpointServiceV2,
  type ScopedRestoreTarget,
} from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";
export const SCOPED_RESTORE_UNAVAILABLE_MESSAGE =
  "The checkpoint snapshots needed for scoped file revert are unavailable. Refresh and try again, or rewind without restoring files.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "active-writer",
      "stale-preview",
      "scoped-restore-unavailable",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "active-writer":
        return ACTIVE_WORKSPACE_WRITER_MESSAGE;
      case "stale-preview":
        return SCOPED_RESTORE_STALE_DETAIL;
      case "scoped-restore-unavailable":
        return SCOPED_RESTORE_UNAVAILABLE_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/**
 * The message clients see when a rollback fails. Only known user-actionable
 * failures get their own explanation; other reasons carry internal ids or raw
 * Git output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  switch (error.reason) {
    case "active-writer":
      return ACTIVE_WORKSPACE_WRITER_MESSAGE;
    case "stale-preview":
      return SCOPED_RESTORE_STALE_DETAIL;
    case "scoped-restore-unavailable":
      return SCOPED_RESTORE_UNAVAILABLE_MESSAGE;
    default:
      break;
  }
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  if (isVcsProcessExitError(restoreCause)) {
    if (restoreCause.detail === GIT_INDEX_LOCKED_DETAIL) return GIT_INDEX_LOCKED_DETAIL;
    if (restoreCause.detail === SCOPED_RESTORE_STALE_DETAIL) return SCOPED_RESTORE_STALE_DETAIL;
  }
  return ROLLBACK_FAILED_MESSAGE;
}

type ScopedLatestCheckpoint = Pick<
  OrchestrationV2Checkpoint,
  "scopeId" | "ordinalWithinScope" | "status" | "ref"
>;

function resolveLatestCheckpointForScope<T extends ScopedLatestCheckpoint>(input: {
  readonly checkpoints: ReadonlyArray<T>;
  readonly scopeId: CheckpointScopeId;
  readonly targetOrdinal: number;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "ordinal" | "status">>;
  readonly isRoot: boolean;
}):
  | { readonly kind: "none" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "ready"; readonly checkpoint: T } {
  let latest: T | undefined;
  for (const candidate of input.checkpoints) {
    if (
      candidate.scopeId !== input.scopeId ||
      candidate.ordinalWithinScope <= input.targetOrdinal ||
      candidate.status === "stale"
    ) {
      continue;
    }
    if (latest === undefined || candidate.ordinalWithinScope > latest.ordinalWithinScope) {
      latest = candidate;
    }
  }
  let maxDiscardedRunOrdinal: number | undefined;
  if (input.isRoot) {
    for (const run of input.runs) {
      if (run.ordinal <= input.targetOrdinal || run.status === "rolled_back") continue;
      if (maxDiscardedRunOrdinal === undefined || run.ordinal > maxDiscardedRunOrdinal) {
        maxDiscardedRunOrdinal = run.ordinal;
      }
    }
  }
  if (latest === undefined) {
    return maxDiscardedRunOrdinal === undefined ? { kind: "none" } : { kind: "unavailable" };
  }
  if (latest.status !== "ready") return { kind: "unavailable" };
  if (maxDiscardedRunOrdinal !== undefined && latest.ordinalWithinScope < maxDiscardedRunOrdinal) {
    return { kind: "unavailable" };
  }
  return { kind: "ready", checkpoint: latest };
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    readonly scopedRestore?: OrchestrationV2CheckpointScopedRestore;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
  readonly previewScopedRollback: (
    input: OrchestrationV2PreviewCheckpointRollbackInput,
  ) => Effect.Effect<OrchestrationV2PreviewCheckpointRollbackResult>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const { name, type } of yield* fileSystem.readDirectoryEntries(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (type === "Directory" || type === "Unknown") &&
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly scopedRestore?: OrchestrationV2CheckpointScopedRestore;
      readonly requestId?: CommandId;
    }) {
      // A leftover folder set aside for a new checkout, kept until the session opens: the
      // provider can still change (reconcile) until then, and any failure puts the folder back.
      let setAside: { readonly worktreePath: string; readonly aside: string } | undefined;
      yield* Effect.addFinalizer(() => {
        if (setAside === undefined) return Effect.void;
        const { worktreePath, aside } = setAside;
        return fileSystem.remove(worktreePath, { recursive: true, force: true }).pipe(
          Effect.andThen(fileSystem.rename(path.join(aside, "folder"), worktreePath)),
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      });
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      if (context.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const scopedRestore = input.scopedRestore;
      const hasScopedRestore = scopedRestore !== undefined;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      const scopedUnavailable = (cause?: unknown) =>
        new CheckpointRollbackExecutionError({
          reason: "scoped-restore-unavailable",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          ...(cause === undefined ? {} : { cause }),
        });
      if (hasScopedRestore && !restoreFiles) return yield* invalidTarget();
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles && !hasScopedRestore) &&
          !(
            checkpoint.status === "missing" &&
            ((!restoreFiles && !hasScopedRestore) || linkedProjectFolder)
          ))
      ) {
        return yield* hasScopedRestore ? scopedUnavailable() : invalidTarget();
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      let rollbackTarget: ProviderAdapter.ProviderAdapterRollbackTarget;
      if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
          context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.providerThreadId !== providerThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "provider-turn-unavailable",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
          providerThreadId: providerThread.id,
          providerTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        rollbackTarget = {
          type: "provider_turn",
          checkpointId: checkpoint.id,
          appRunOrdinal: targetOrdinal,
          providerTurn: targetTurn,
          ...(message === undefined ? {} : { message }),
        };
      }

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const activeWriter = hasActiveWorkspaceWriter(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      const activeWriterError = () =>
        new CheckpointRollbackExecutionError({
          reason: "active-writer",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      const stalePreviewError = (cause?: unknown) =>
        new CheckpointRollbackExecutionError({
          reason: "stale-preview",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          ...(cause === undefined ? {} : { cause }),
        });

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      if (hasScopedRestore) {
        if (yield* activeWriter) return yield* activeWriterError();
      } else if (taskFolder !== null && branch != null) {
        yield* ensureProviderCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: (checkout) =>
            gitWorkflow.pruneWorktrees({ cwd: checkout.repositoryPath }).pipe(
              Effect.andThen(
                gitWorkflow.createWorktree(
                  { cwd: checkout.repositoryPath, refName: branch, path: checkout.worktreePath },
                  // The restore that follows needs index.lock.
                  { refreshIndexBeforeReturning: true },
                ),
              ),
            ),
        });
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          yield* ensureProviderCanOpen;
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = gitWorkflow
              .pruneWorktrees({ cwd: project.value.workspaceRoot })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: project.value.workspaceRoot, refName: branch, path: worktreePath },
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
              );
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  setAside = { worktreePath, aside };
                }),
              );
              yield* recreate;
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (hasScopedRestore) {
        if (yield* activeWriter) return yield* activeWriterError();
      } else if (restoreFiles && !(yield* isolated)) {
        return yield* sharedWorkspace();
      }

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const readable =
        restoreFiles && taskFolder !== null
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: scope,
              projectId: context.thread.projectId,
              worktreePath,
            })
          : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* hasScopedRestore
          ? scopedUnavailable(new Error("The thread's repositories could not be read."))
          : new CheckpointRollbackExecutionError({
              reason: "unexpected-failure",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
              cause: new Error("The thread's repositories could not be read."),
            });
      }
      const repositories = readable;
      const checkpointContext =
        repositories.length === 0 && !hasScopedRestore
          ? null
          : yield* projections.getCheckpointContext(input.threadId);
      const recorded = checkpointContext?.checkpoints ?? [];
      const allRuns = checkpointContext?.runs ?? [];
      const repositoryTargets = repositories.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const unrestorable = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              candidate.status !== "stale" &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0 && !hasScopedRestore) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (!hasScopedRestore && restoreFiles && restoreTargets.length === 0) {
        return yield* invalidTarget();
      }

      const scopedTargets: Array<
        ScopedRestoreTarget & {
          readonly paths: OrchestrationV2CheckpointScopedRestore["scopes"][number]["paths"];
        }
      > = [];
      if (scopedRestore !== undefined) {
        const candidates = new Map(
          [
            ...(checkpoint.status === "ready"
              ? [{ scope, targetCheckpoint: checkpoint, isRoot: true }]
              : []),
            ...repositoryTargets.map((entry) => ({
              scope: entry.scope,
              targetCheckpoint: entry.checkpoint,
              isRoot: false,
            })),
          ].map((entry) => [entry.scope.id, entry] as const),
        );
        for (const requestedScope of scopedRestore.scopes) {
          const candidate = candidates.get(requestedScope.scopeId);
          if (candidate === undefined) {
            return yield* scopedUnavailable(
              new Error(`Scope ${requestedScope.scopeId} is unavailable for scoped revert.`),
            );
          }
          const latest = resolveLatestCheckpointForScope({
            checkpoints: recorded,
            scopeId: candidate.scope.id,
            targetOrdinal: candidate.isRoot
              ? candidate.targetCheckpoint.ordinalWithinScope
              : targetOrdinal,
            runs: allRuns,
            isRoot: candidate.isRoot,
          });
          if (latest.kind !== "ready") {
            return yield* scopedUnavailable(
              new Error(`Latest checkpoint for scope ${candidate.scope.id} is unavailable.`),
            );
          }
          scopedTargets.push({
            scope: candidate.scope,
            targetCheckpoint: candidate.targetCheckpoint,
            latestCheckpoint: latest.checkpoint,
            paths: requestedScope.paths,
          });
        }
        const verified = yield* checkpoints.verifyScopedRestore({
          targets: scopedTargets,
          scopes: [scope, ...repositories],
        });
        if (!verified.valid) {
          if (verified.missingRefs) return yield* scopedUnavailable();
          return yield* stalePreviewError();
        }
      }

      const modelSelection = context.thread.modelSelection;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: context.thread,
        modelSelection,
      });
      const existingSession = context.providerSession;
      const session = yield* sessions.open({
        threadId: input.threadId,
        providerSessionId: providerThread.providerSessionId,
        modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        expectedDriver,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      if (setAside !== undefined) {
        const { aside } = setAside;
        const recreated = setAside.worktreePath;
        setAside = undefined;
        // The restore below resets tracked and untracked files, so ignored ones such as
        // .env.local survive as in any file rewind; a failed move keeps the set-aside copy.
        yield* moveMissingEntries(path.join(aside, "folder"), recreated).pipe(
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      }

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      // A first prompt stopped before the provider started left no native conversation to rewind.
      const providerNeverStarted =
        providerThread.nativeThreadRef?.nativeId == null && providerThreadTurns.length === 0;
      const snapshot =
        runsToRollback.length === 0 || providerNeverStarted
          ? { providerThread }
          : yield* session.rollbackThread({
              providerThread,
              target: rollbackTarget,
              providerThreadTurns,
            });
      if (hasScopedRestore) {
        yield* checkpoints
          .restoreScoped({ targets: scopedTargets, scopes: [scope, ...repositories] })
          .pipe(
            Effect.mapError((cause) => {
              const inner = isCheckpointRestoreError(cause) ? cause.cause : undefined;
              return isVcsProcessExitError(inner) && inner.detail === SCOPED_RESTORE_STALE_DETAIL
                ? stalePreviewError(cause)
                : cause;
            }),
          );
      } else if (restoreFiles) {
        yield* checkpoints.restore({ targets: restoreTargets, scopes: [scope, ...repositories] });
      }
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const freshContext = yield* projections.getCheckpointRollbackContext(
            input.threadId,
            input,
          );
          if (freshContext.thread.deletedAt !== null) return null;
          if (
            freshContext.providerThread === undefined ||
            freshContext.providerThread.id !== freshContext.thread.activeProviderThreadId ||
            freshContext.providerThread.providerInstanceId !==
              freshContext.thread.modelSelection.instanceId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-provider-changed",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: freshContext.thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...freshContext.thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                // A rewind can replace the native session. Queued and starting runs still point at this row.
                id: providerThread.id,
                createdAt: providerThread.createdAt,
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline
                  ? { firstRunOrdinal: providerThread.firstRunOrdinal }
                  : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toProviderThreadId: providerThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of freshContext.staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          yield* eventSink.write({ events });
          return freshContext;
        }),
      );
      if (committed === null) return;

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them.
      const staleScopeCheckpoints = committed.staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      if (staleScopeCheckpoints.length > 0) {
        yield* checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Edit from here kept stale checkpoint refs", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }
      yield* checkpoints.discardRepositorySnapshots({
        rootScope: scope,
        thread: committed.thread,
        ordinals: committed.runsToRollback.map((run) => run.ordinal),
      });
    }, Effect.scoped);

    const previewScopedRollback: CheckpointRollbackServiceV2Shape["previewScopedRollback"] =
      Effect.fn("orchestrationV2.checkpointRollback.previewScopedRollback")(function* (input) {
        const unavailable = (
          blockedReason: OrchestrationV2CheckpointRollbackBlockedReason,
        ): OrchestrationV2PreviewCheckpointRollbackResult => ({
          available: false,
          blockedReason,
          scopes: [],
        });
        const checkpointContext = yield* projections
          .getThreadRecords(input.threadId, ["runs", "checkpoints", "checkpointScopes"])
          .pipe(Effect.orElseSucceed(() => null));
        if (checkpointContext === null) return unavailable("missing-target-checkpoint");
        const thread = yield* projections
          .getThread(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (thread === null || thread.deletedAt !== null) {
          return unavailable("missing-target-checkpoint");
        }
        const scope = checkpointContext.checkpointScopes.find(
          (candidate) => candidate.id === input.scopeId,
        );
        const checkpoint = checkpointContext.checkpoints.find(
          (candidate) => candidate.id === input.checkpointId,
        );
        if (
          scope === undefined ||
          checkpoint === undefined ||
          typeof scope.repositoryPath === "string" ||
          checkpoint.scopeId !== scope.id
        ) {
          return unavailable("missing-target-checkpoint");
        }
        if (isIntermediateCheckpointBaseline(checkpoint)) {
          return unavailable("conversation-only");
        }
        const worktreePath = thread.worktreePath;
        const taskFolder =
          worktreePath === null
            ? null
            : yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
        const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
        if (
          checkpoint.status !== "ready" &&
          !(checkpoint.status === "missing" && linkedProjectFolder)
        ) {
          return unavailable("missing-target-checkpoint");
        }
        const activeWriter = yield* hasActiveWorkspaceWriter(thread, scope, taskFolder, {
          fileSystem,
          projections,
          projects,
          path,
        }).pipe(Effect.orElseSucceed(() => true));
        if (activeWriter) return unavailable("active-writer");
        const readable =
          taskFolder !== null
            ? yield* checkpoints.repositoryScopesIfReadable({
                rootScope: scope,
                projectId: thread.projectId,
                worktreePath,
              })
            : [];
        if (readable === null) return unavailable("unreadable-repositories");
        const repositories = readable;
        const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
        const repositoryTargets = repositories.flatMap((repository) => {
          const target = repositoryRewindCheckpoint(
            checkpointContext.checkpoints.filter(
              (candidate) => candidate.scopeId === repository.id,
            ),
            targetOrdinal,
          );
          return target === null ? [] : [{ scope: repository, checkpoint: target }];
        });
        const candidates = [
          ...(checkpoint.status === "ready"
            ? [{ scope, targetCheckpoint: checkpoint, isRoot: true }]
            : []),
          ...repositoryTargets.map((entry) => ({
            scope: entry.scope,
            targetCheckpoint: entry.checkpoint,
            isRoot: false,
          })),
        ];
        if (candidates.length === 0) return unavailable("missing-target-checkpoint");
        const allScopes = [scope, ...repositories];
        const scopesOut: Array<OrchestrationV2PreviewCheckpointRollbackScope> = [];
        let topBlocked: OrchestrationV2CheckpointRollbackBlockedReason | undefined;
        for (const candidate of candidates) {
          const rel = candidate.isRoot
            ? undefined
            : path.relative(scope.cwd, candidate.scope.cwd).split(path.sep).join("/");
          const baseScope = {
            scopeId: candidate.scope.id,
            name: candidate.scope.label ?? path.basename(candidate.scope.cwd),
            cwd: candidate.scope.cwd,
            ...(rel !== undefined && rel !== "" ? { relativePath: rel } : {}),
          };
          const latest = resolveLatestCheckpointForScope({
            checkpoints: checkpointContext.checkpoints,
            scopeId: candidate.scope.id,
            targetOrdinal: candidate.isRoot
              ? candidate.targetCheckpoint.ordinalWithinScope
              : targetOrdinal,
            runs: checkpointContext.runs,
            isRoot: candidate.isRoot,
          });
          if (latest.kind === "none") {
            scopesOut.push({ ...baseScope, files: [] });
            continue;
          }
          if (latest.kind === "unavailable") {
            if (candidate.isRoot && topBlocked === undefined) {
              topBlocked = "missing-latest-checkpoint";
            }
            scopesOut.push({
              ...baseScope,
              files: [],
              blockedReason: "missing-latest-checkpoint",
            });
            continue;
          }
          const preview = yield* checkpoints
            .previewScopedRestore({
              scope: candidate.scope,
              targetCheckpoint: candidate.targetCheckpoint,
              latestCheckpoint: latest.checkpoint,
              scopes: allScopes,
            })
            .pipe(Effect.orElseSucceed(() => ({ status: "missing-latest" as const })));
          if (preview.status === "unsupported") {
            if (topBlocked === undefined) topBlocked = "unsupported-vcs";
            scopesOut.push({ ...baseScope, files: [], blockedReason: "unsupported-vcs" });
            continue;
          }
          if (preview.status === "missing-target") {
            if (candidate.isRoot && topBlocked === undefined) {
              topBlocked = "missing-target-checkpoint";
            }
            scopesOut.push({
              ...baseScope,
              files: [],
              blockedReason: "missing-target-checkpoint",
            });
            continue;
          }
          if (preview.status === "missing-latest") {
            if (candidate.isRoot && topBlocked === undefined) {
              topBlocked = "missing-latest-checkpoint";
            }
            scopesOut.push({
              ...baseScope,
              files: [],
              blockedReason: "missing-latest-checkpoint",
            });
            continue;
          }
          scopesOut.push({
            ...baseScope,
            files: preview.result.files,
            ...(preview.result.truncated ? { truncated: true } : {}),
            ...(preview.result.skippedUnsupportedPaths.length > 0
              ? { skippedUnsupportedPaths: preview.result.skippedUnsupportedPaths }
              : {}),
          });
        }
        if (
          topBlocked === undefined &&
          linkedProjectFolder &&
          scopesOut.length > 0 &&
          scopesOut.every((entry) => entry.blockedReason !== undefined)
        ) {
          topBlocked = scopesOut[0]?.blockedReason;
        }
        if (topBlocked !== undefined) {
          return { available: false, blockedReason: topBlocked, scopes: scopesOut };
        }
        return { available: true, scopes: scopesOut };
      });

    return CheckpointRollbackServiceV2.of({
      previewScopedRollback,
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) {
            if (input.scopedRestore === undefined) return yield* execute(input);
            const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
            if (context.scope === undefined) return yield* execute(input);
            const localPath = path.resolve(context.scope.cwd);
            return yield* withCheckpointRestoreReservation(
              fileSystem,
              path,
              localPath,
              withWorkspaceLease(localPath, execute(input)),
            );
          }
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
