import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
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
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import {
  isAgentSessionImportThreadId,
  REIMPORTED_HISTORY_ROLLBACK_MESSAGE,
  type VerifiedImportedCreation,
} from "./importedThreadHistory.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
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

export const PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE =
  "The rewind may have already changed your files or provider conversation, but T3 Code could not finish recording it. Refresh and check your files and conversation before continuing.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "reimported-history-ambiguous",
      "rollback-partially-applied",
      "rollback-commit-failed",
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
      case "reimported-history-ambiguous":
        return REIMPORTED_HISTORY_ROLLBACK_MESSAGE;
      case "rollback-partially-applied":
      case "rollback-commit-failed":
        return PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE;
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
 * The message clients see when a rollback fails. Only a held Git index lock
 * gets its own explanation; other reasons carry internal ids or raw Git
 * output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "reimported-history-ambiguous") return REIMPORTED_HISTORY_ROLLBACK_MESSAGE;
  if (error.reason === "rollback-partially-applied" || error.reason === "rollback-commit-failed") {
    return PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE;
  }
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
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

    const MAX_IN_FLIGHT_ROLLBACKS = 64;
    type PendingRollbackCommit = {
      readonly kind: "pending-commit";
      readonly verifiedCreation: VerifiedImportedCreation | null;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly snapshotProviderThread: OrchestrationV2ProviderThread;
      readonly targetOrdinal: number;
      readonly staleCheckpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
      readonly runsToRollback: ReadonlyArray<OrchestrationV2Run>;
      readonly rootNodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
      readonly unrestorable: ReadonlyArray<OrchestrationV2CheckpointScope>;
      readonly scope: OrchestrationV2CheckpointScope;
      readonly thread: OrchestrationV2AppThread;
    };
    type InFlightRollback =
      | PendingRollbackCommit
      | {
          readonly kind: "aborted-after-mutation";
        };
    const inFlightRollbacks = new Map<CommandId, InFlightRollback>();
    const rememberInFlightRollback = (requestId: CommandId, state: InFlightRollback) => {
      inFlightRollbacks.delete(requestId);
      inFlightRollbacks.set(requestId, state);
      if (inFlightRollbacks.size > MAX_IN_FLIGHT_ROLLBACKS) {
        const oldest = inFlightRollbacks.keys().next().value;
        if (oldest !== undefined) inFlightRollbacks.delete(oldest);
      }
    };
    const isSettledRollbackRequest = (
      thread: Pick<OrchestrationV2AppThread, "deletedAt" | "rollbackRequestId" | "rollbackFailure">,
      requestId: CommandId | undefined,
    ): boolean =>
      thread.deletedAt !== null ||
      (requestId !== undefined &&
        (thread.rollbackFailure?.requestId === requestId ||
          (thread.rollbackRequestId !== undefined && thread.rollbackRequestId !== requestId)));

    // Runs inside execute's span; also resumes commit-only retries without re-rewinding provider or files.
    const commitRollback = Effect.fnUntraced(function* (
      input: {
        readonly threadId: ThreadId;
        readonly providerThreadId: ProviderThreadId;
        readonly checkpointId: CheckpointId;
        readonly requestId?: CommandId;
      },
      pending: PendingRollbackCommit,
      options: { readonly mutatedExternalState: boolean; readonly isResume: boolean },
    ) {
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands
        .withLock(
          input.threadId,
          Effect.gen(function* () {
            const needsThreadRead =
              pending.verifiedCreation !== null ||
              options.isResume ||
              (input.requestId !== undefined && pending.unrestorable.length > 0);
            const latestThread = needsThreadRead
              ? yield* Effect.suspend(() => projections.getThread(input.threadId)).pipe(
                  Effect.retry({ times: 2 }),
                )
              : undefined;
            if (
              latestThread !== undefined &&
              isSettledRollbackRequest(latestThread, input.requestId)
            ) {
              if (input.requestId !== undefined) inFlightRollbacks.delete(input.requestId);
              return false;
            }
            if (pending.verifiedCreation !== null && latestThread !== undefined) {
              const currentCreation = yield* Effect.suspend(() =>
                projections.verifyImportedThreadRollbackHistory({
                  threadId: input.threadId,
                  historyOrigin: latestThread.historyOrigin,
                  ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                }),
              ).pipe(Effect.retry({ times: 2 }));
              if (
                currentCreation === null ||
                currentCreation.creationSequence !== pending.verifiedCreation.creationSequence ||
                currentCreation.creationEventId !== pending.verifiedCreation.creationEventId
              ) {
                if (options.mutatedExternalState && input.requestId !== undefined) {
                  rememberInFlightRollback(input.requestId, { kind: "aborted-after-mutation" });
                }
                return yield* new CheckpointRollbackExecutionError({
                  reason: options.mutatedExternalState
                    ? "rollback-partially-applied"
                    : "reimported-history-ambiguous",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                });
              }
            }
            const now = yield* DateTime.now;
            const makeEvent = <Event extends OrchestrationV2DomainEvent>(
              event: Omit<Event, "id">,
            ) =>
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
            if (
              input.requestId !== undefined &&
              pending.unrestorable.length > 0 &&
              latestThread !== undefined
            ) {
              events.push(
                yield* makeEvent({
                  type: "thread.metadata-updated",
                  threadId: input.threadId,
                  providerInstanceId: latestThread.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...latestThread,
                    rollbackUnrestored: {
                      requestId: input.requestId,
                      repositories: pending.unrestorable.map(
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
                driver: pending.providerThread.driver,
                providerInstanceId: pending.providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...pending.snapshotProviderThread,
                  lastRunOrdinal: pending.targetOrdinal === 0 ? null : pending.targetOrdinal,
                  updatedAt: now,
                },
              }),
            );
            for (const staleCheckpoint of pending.staleCheckpoints) {
              events.push(
                yield* makeEvent({
                  type: "checkpoint.captured",
                  threadId: input.threadId,
                  ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                  nodeId: staleCheckpoint.nodeId,
                  providerInstanceId: pending.providerThread.providerInstanceId,
                  occurredAt: now,
                  payload: { ...staleCheckpoint, status: "stale" },
                }),
              );
            }
            for (const run of pending.runsToRollback) {
              const rootNode = pending.rootNodes.find(
                (candidate) => candidate.id === run.rootNodeId,
              );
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
            yield* Effect.suspend(() => eventSink.write({ events })).pipe(
              Effect.retry({ times: 2 }),
            );
            if (input.requestId !== undefined) inFlightRollbacks.delete(input.requestId);
            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) => {
            if (isCheckpointRollbackExecutionError(cause)) return cause;
            if (options.mutatedExternalState && input.requestId !== undefined) {
              rememberInFlightRollback(input.requestId, pending);
              return new CheckpointRollbackExecutionError({
                reason: "rollback-commit-failed",
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
                cause,
              });
            }
            return new CheckpointRollbackExecutionError({
              reason: options.mutatedExternalState
                ? "rollback-partially-applied"
                : "unexpected-failure",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
              cause,
            });
          }),
        );
      if (!committed) return;

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them.
      const staleScopeCheckpoints = pending.staleCheckpoints.filter(
        (stale) => stale.scopeId === pending.scope.id,
      );
      if (staleScopeCheckpoints.length > 0) {
        yield* checkpoints
          .deleteStaleRefs({ scope: pending.scope, checkpoints: staleScopeCheckpoints })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Edit from here kept stale checkpoint refs", {
                threadId: input.threadId,
                cause,
              }),
            ),
          );
      }
      yield* checkpoints.discardRepositorySnapshots({
        rootScope: pending.scope,
        thread: pending.thread,
        ordinals: pending.runsToRollback.map((run) => run.ordinal),
      });
    });

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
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
      const importedRollbackCheck = isAgentSessionImportThreadId(input.threadId)
        ? yield* threadCommands.withLock(
            input.threadId,
            Effect.gen(function* () {
              const current = yield* projections.getCheckpointRollbackContext(
                input.threadId,
                input,
              );
              if (isSettledRollbackRequest(current.thread, input.requestId)) {
                return { context: current, verifiedCreation: null };
              }
              const verifiedCreation = yield* projections.verifyImportedThreadRollbackHistory({
                threadId: input.threadId,
                historyOrigin: current.thread.historyOrigin,
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
              });
              if (verifiedCreation === null) {
                return yield* new CheckpointRollbackExecutionError({
                  reason: "reimported-history-ambiguous",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                });
              }
              return { context: current, verifiedCreation };
            }),
          )
        : {
            context: yield* projections.getCheckpointRollbackContext(input.threadId, input),
            verifiedCreation: null,
          };
      const { context, verifiedCreation } = importedRollbackCheck;
      if (isSettledRollbackRequest(context.thread, input.requestId)) return;
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback, staleCheckpoints } =
        context;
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
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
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

      const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
      const rollbackTarget: ProviderAdapter.ProviderAdapterV2RollbackTarget =
        targetOrdinal === 0
          ? {
              type: "thread_start",
              checkpointId: checkpoint.id,
              appRunOrdinal: 0,
            }
          : yield* Effect.gen(function* () {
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
              return {
                type: "provider_turn" as const,
                checkpointId: checkpoint.id,
                appRunOrdinal: targetOrdinal,
                providerTurn: targetTurn,
                ...(message === undefined ? {} : { message }),
              };
            });

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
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

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      if (taskFolder !== null && branch != null) {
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

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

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
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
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
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();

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
        setAside = undefined;
        yield* fileSystem.remove(aside, { recursive: true, force: true }).pipe(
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
      const shouldRollbackProvider = runsToRollback.length > 0 && !providerNeverStarted;
      const snapshot = shouldRollbackProvider
        ? yield* session.rollbackThread({
            providerThread,
            target: rollbackTarget,
            providerThreadTurns,
          })
        : { providerThread };
      if (restoreFiles) {
        yield* checkpoints.restore({ targets: restoreTargets, scopes: [scope, ...repositories] });
      }
      const mutatedExternalState = shouldRollbackProvider || restoreFiles;
      yield* commitRollback(
        input,
        {
          kind: "pending-commit",
          verifiedCreation,
          providerThread,
          snapshotProviderThread: snapshot.providerThread,
          targetOrdinal,
          staleCheckpoints,
          runsToRollback,
          rootNodes: context.rootNodes,
          unrestorable,
          scope,
          thread: context.thread,
        },
        { mutatedExternalState, isResume: false },
      );
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          const inFlight =
            input.requestId === undefined ? undefined : inFlightRollbacks.get(input.requestId);
          if (inFlight !== undefined) {
            if (inFlight.kind === "aborted-after-mutation") {
              const thread = yield* projections.getThread(input.threadId).pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                }),
                Effect.mapError(
                  (cause) =>
                    new CheckpointRollbackExecutionError({
                      reason: "rollback-partially-applied",
                      threadId: input.threadId,
                      providerThreadId: input.providerThreadId,
                      checkpointId: input.checkpointId,
                      cause,
                    }),
                ),
              );
              if (thread === null || isSettledRollbackRequest(thread, input.requestId)) {
                if (input.requestId !== undefined) inFlightRollbacks.delete(input.requestId);
                return;
              }
              return yield* new CheckpointRollbackExecutionError({
                reason: "rollback-partially-applied",
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
              });
            }
            const resumeCommit = commitRollback(input, inFlight, {
              mutatedExternalState: true,
              isResume: true,
            });
            if (inFlight.thread.worktreePath === null) return yield* resumeCommit;
            return yield* withWorkspaceLease(
              path.resolve(inFlight.thread.worktreePath),
              resumeCommit,
            );
          }
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (isSettledRollbackRequest(thread, input.requestId)) return;
          if (thread.worktreePath === null) return yield* execute(input);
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
