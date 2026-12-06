import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  ProviderThreadId,
  repositoryRewindCheckpoint,
  ThreadId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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
import {
  CheckpointRestoreError,
  CheckpointServiceV2,
  type PreparedCheckpointRestore,
} from "./CheckpointService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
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

export const ACTIVE_RUN_ROLLBACK_MESSAGE =
  "Cannot roll back while a run is active for this thread.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "active-run-in-progress",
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
      case "active-run-in-progress":
        return ACTIVE_RUN_ROLLBACK_MESSAGE;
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

const isGitIndexLockedCause = (cause: unknown): boolean => {
  const restoreCause = isCheckpointRestoreError(cause) ? cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL;
};

const isRetryableUnchangedRestoreFailure = (cause: unknown): boolean =>
  isCheckpointRestoreError(cause) &&
  cause.workspaceUnchanged === true &&
  isGitIndexLockedCause(cause);

/**
 * The message clients see when a rollback fails. Only a held Git index lock
 * gets its own explanation; other reasons carry internal ids or raw Git
 * output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "reimported-history-ambiguous") return REIMPORTED_HISTORY_ROLLBACK_MESSAGE;
  if (error.reason === "active-run-in-progress") return ACTIVE_RUN_ROLLBACK_MESSAGE;
  if (error.reason === "rollback-partially-applied" || error.reason === "rollback-commit-failed") {
    return PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE;
  }
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  return isGitIndexLockedCause(error.cause) ? GIT_INDEX_LOCKED_DETAIL : ROLLBACK_FAILED_MESSAGE;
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
    /** The outbox effect carrying durable rollback progress across retries and restarts. */
    readonly effectId?: string;
    /** Attempt count on the claimed outbox row (1 on first claim). */
    readonly attemptCount?: number;
    /** Durable progress loaded on the claimed outbox row, used if reloading outbox progress fails. */
    readonly claimedProgress?: EffectOutbox.RollbackProgressV2;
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
  | EffectOutbox.EffectOutboxV2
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
    const outbox = yield* EffectOutbox.EffectOutboxV2;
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

    type ExecuteInput = Parameters<CheckpointRollbackServiceV2Shape["execute"]>[0];
    type RollbackCommitInput = {
      readonly verifiedCreation: VerifiedImportedCreation | null;
      readonly snapshotProviderThread: OrchestrationV2ProviderThread;
      readonly unrestorableLabels: ReadonlyArray<string>;
    };

    // Once external mutations begin, another rollback id can never silently discard this outcome.
    const isSettledAfterMutation = (
      thread: Pick<
        OrchestrationV2AppThread,
        "deletedAt" | "rollbackCompletedRequestId" | "rollbackFailure"
      >,
      requestId: CommandId | undefined,
    ): boolean =>
      thread.deletedAt !== null ||
      (requestId !== undefined &&
        (thread.rollbackCompletedRequestId === requestId ||
          thread.rollbackFailure?.requestId === requestId));

    const isSettledBeforeMutation = (
      thread: Pick<
        OrchestrationV2AppThread,
        "deletedAt" | "rollbackRequestId" | "rollbackCompletedRequestId" | "rollbackFailure"
      >,
      requestId: CommandId | undefined,
    ): boolean =>
      isSettledAfterMutation(thread, requestId) ||
      (requestId !== undefined &&
        thread.rollbackRequestId !== undefined &&
        thread.rollbackRequestId !== requestId);

    const progressKey = (input: Pick<ExecuteInput, "effectId" | "requestId">) =>
      input.requestId === undefined && input.effectId === undefined
        ? undefined
        : {
            ...(input.effectId === undefined ? {} : { effectId: input.effectId }),
            requestId: input.requestId ?? CommandId.make(input.effectId!),
          };

    const loadProgress = (
      input: Pick<ExecuteInput, "effectId" | "requestId" | "attemptCount" | "claimedProgress">,
    ): Effect.Effect<EffectOutbox.RollbackProgressStateV2, EffectOutbox.EffectOutboxError> => {
      const key = progressKey(input);
      const claimedFallback: EffectOutbox.RollbackProgressStateV2 = {
        progress: input.claimedProgress,
        previouslyAttempted: (input.attemptCount ?? 0) > 1,
      };
      if (key === undefined) return Effect.succeed(claimedFallback);
      return outbox.getRollbackProgress(key).pipe(
        Effect.map(
          Option.match({
            onNone: () => claimedFallback,
            onSome: (state) => ({
              progress: state.progress ?? input.claimedProgress,
              previouslyAttempted: state.previouslyAttempted || claimedFallback.previouslyAttempted,
            }),
          }),
        ),
        Effect.catch((cause) =>
          input.claimedProgress !== undefined || claimedFallback.previouslyAttempted
            ? Effect.logWarning(
                "Falling back to claimed rollback progress after outbox read failed",
                {
                  effectId: input.effectId,
                  requestId: input.requestId,
                  cause,
                },
              ).pipe(Effect.as(claimedFallback))
            : Effect.fail(cause),
        ),
      );
    };

    const persistProgress = (
      input: Pick<ExecuteInput, "effectId" | "requestId">,
      progress: EffectOutbox.RollbackProgressV2 | undefined,
    ) => {
      const key = progressKey(input);
      if (key === undefined) return Effect.succeed(false);
      return Effect.suspend(() => outbox.setRollbackProgress({ ...key, progress })).pipe(
        Effect.retry({ times: 2 }),
        Effect.filterOrFail(
          (updated) => updated || input.effectId === undefined,
          () =>
            new EffectOutbox.EffectOutboxError({
              operation: "set-rollback-progress",
              ...(input.effectId === undefined ? {} : { effectId: input.effectId }),
              cause: "Rollback outbox row was not found.",
            }),
        ),
      );
    };

    const resolveRestoreTargets = Effect.fnUntraced(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly restoreFiles: boolean;
      readonly thread: OrchestrationV2AppThread;
      readonly checkpoint: OrchestrationV2Checkpoint;
      readonly scope: OrchestrationV2CheckpointScope;
      readonly targetOrdinal: number;
      readonly hasTaskFolder: boolean;
    }) {
      const readable =
        input.restoreFiles && input.hasTaskFolder
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: input.scope,
              projectId: input.thread.projectId,
              worktreePath: input.thread.worktreePath,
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
          input.targetOrdinal,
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
              candidate.ordinalWithinScope > input.targetOrdinal &&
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
        ...(input.checkpoint.status === "ready"
          ? [{ scope: input.scope, checkpoint: input.checkpoint }]
          : []),
        ...repositoryTargets,
      ];
      const unrestorableLabels = unrestorable.map(
        (repository) => repository.label ?? path.basename(repository.cwd),
      );
      return { repositories, restoreTargets, unrestorableLabels };
    });

    const validateRollbackTarget = Effect.fnUntraced(function* (
      input: ExecuteInput,
      context: {
        readonly thread: OrchestrationV2AppThread;
        readonly providerThread: OrchestrationV2ProviderThread | undefined;
        readonly checkpoint: OrchestrationV2Checkpoint | undefined;
        readonly scope: OrchestrationV2CheckpointScope | undefined;
        readonly hasActiveRun?: boolean;
      },
      options?: { readonly taskFolder?: { readonly projectIsWorktree: boolean } | null },
    ) {
      if (context.hasActiveRun === true) {
        return { ok: false as const, reason: "active-run-in-progress" as const };
      }
      const { providerThread, checkpoint, scope } = context;
      const restoreFiles = input.restoreFiles !== false;
      const providerSessionId = providerThread?.providerSessionId ?? null;
      if (
        providerThread === undefined ||
        providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id
      ) {
        return { ok: false as const, reason: "rollback-target-invalid" as const };
      }
      // Missing or failed snapshots support conversation rewind; missing ones also restoring a
      // task folder's repositories when the linked project folder itself has no snapshot.
      let linkedProjectFolder = false;
      if (checkpoint.status === "missing" && restoreFiles) {
        const folder =
          options?.taskFolder !== undefined
            ? options.taskFolder
            : context.thread.worktreePath === null
              ? null
              : yield* taskFolders.find(context.thread.worktreePath);
        linkedProjectFolder = folder !== null && !folder.projectIsWorktree;
      }
      const statusAllowed =
        checkpoint.status === "ready" ||
        (checkpoint.status === "error" && !restoreFiles) ||
        (checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder));
      if (!statusAllowed) {
        return { ok: false as const, reason: "rollback-target-invalid" as const };
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return { ok: false as const, reason: "active-provider-changed" as const };
      }
      return {
        ok: true as const,
        providerThread: { ...providerThread, providerSessionId },
        checkpoint,
        scope,
      };
    });

    const restoreCheckpointFiles = Effect.fnUntraced(function* (params: {
      readonly input: ExecuteInput;
      readonly verifiedCreation: VerifiedImportedCreation | null;
      readonly providerRewound: boolean;
      readonly snapshotProviderThread: OrchestrationV2ProviderThread;
      readonly unrestorableLabels: ReadonlyArray<string>;
      readonly restoreTargets: Parameters<CheckpointServiceV2["Service"]["restore"]>[0]["targets"];
      readonly scopes: Parameters<CheckpointServiceV2["Service"]["restore"]>[0]["scopes"];
      readonly prepared?: PreparedCheckpointRestore;
    }) {
      yield* persistProgress(params.input, {
        stage: "mutating-files",
        verifiedCreation: params.verifiedCreation,
        providerRewound: params.providerRewound,
        snapshotProviderThread: params.snapshotProviderThread,
        unrestorableLabels: params.unrestorableLabels,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointRollbackExecutionError({
              reason: params.providerRewound ? "rollback-partially-applied" : "unexpected-failure",
              threadId: params.input.threadId,
              providerThreadId: params.input.providerThreadId,
              checkpointId: params.input.checkpointId,
              cause,
            }),
        ),
      );

      yield* checkpoints
        .restore({
          targets: params.restoreTargets,
          scopes: params.scopes,
          ...(params.prepared === undefined ? {} : { prepared: params.prepared }),
        })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.gen(function* () {
                const error =
                  Option.getOrUndefined(Cause.findErrorOption(cause)) ?? Cause.squash(cause);
                const retryableUnchanged = isRetryableUnchangedRestoreFailure(error);
                if (params.providerRewound) {
                  // Retry only the file restore when the restore layer confirms no workspace changes remain.
                  if (retryableUnchanged) {
                    const saved = yield* persistProgress(params.input, {
                      stage: "provider-rewound",
                      verifiedCreation: params.verifiedCreation,
                      snapshotProviderThread: params.snapshotProviderThread,
                      unrestorableLabels: params.unrestorableLabels,
                    }).pipe(Effect.orElseSucceed(() => false));
                    return yield* new CheckpointRollbackExecutionError({
                      reason: saved ? "rollback-commit-failed" : "rollback-partially-applied",
                      threadId: params.input.threadId,
                      providerThreadId: params.input.providerThreadId,
                      checkpointId: params.input.checkpointId,
                      cause: error,
                    });
                  }
                  yield* persistProgress(params.input, { stage: "aborted-after-mutation" }).pipe(
                    Effect.ignore,
                  );
                  return yield* new CheckpointRollbackExecutionError({
                    reason: "rollback-partially-applied",
                    threadId: params.input.threadId,
                    providerThreadId: params.input.providerThreadId,
                    checkpointId: params.input.checkpointId,
                    cause: error,
                  });
                }
                if (retryableUnchanged) {
                  const hasDurableKey = progressKey(params.input) !== undefined;
                  const resetOk =
                    !hasDurableKey ||
                    (yield* persistProgress(params.input, { stage: "pending" }).pipe(
                      Effect.orElseSucceed(() => false),
                    ));
                  if (resetOk) {
                    return yield* Effect.failCause(cause);
                  }
                }
                yield* persistProgress(params.input, { stage: "aborted-after-mutation" }).pipe(
                  Effect.ignore,
                );
                return yield* new CheckpointRollbackExecutionError({
                  reason: "rollback-partially-applied",
                  threadId: params.input.threadId,
                  providerThreadId: params.input.providerThreadId,
                  checkpointId: params.input.checkpointId,
                  cause: error,
                });
              }),
          ),
        );
    });

    // Runs inside execute's span; also resumes commit-only retries without re-rewinding provider or files.
    const commitRollback = Effect.fnUntraced(function* (
      input: ExecuteInput,
      pending: RollbackCommitInput,
      options: {
        readonly mutatedExternalState: boolean;
        readonly durableRetryStateSaved: boolean;
      },
    ) {
      // Lock against full-row thread writes and provider switches before committing rollback events.
      const committed = yield* threadCommands
        .withLock(
          input.threadId,
          Effect.gen(function* () {
            const current = yield* Effect.suspend(() =>
              projections.getCheckpointRollbackContext(input.threadId, input),
            ).pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
              }),
              Effect.retry({ times: 2 }),
            );
            if (current === null || isSettledAfterMutation(current.thread, input.requestId)) {
              return null;
            }
            const validation = yield* validateRollbackTarget(input, current);
            if (!validation.ok) {
              if (options.mutatedExternalState) {
                yield* persistProgress(input, { stage: "aborted-after-mutation" }).pipe(
                  Effect.ignore,
                );
              }
              return yield* new CheckpointRollbackExecutionError({
                reason: options.mutatedExternalState
                  ? "rollback-partially-applied"
                  : validation.reason,
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
              });
            }
            const latestThread = current.thread;
            const { providerThread, checkpoint, scope } = validation;
            const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
            const { staleCheckpoints, runsToRollback, rootNodes } = current;
            const threadForCleanup = current.thread;

            if (pending.verifiedCreation !== null) {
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
                if (options.mutatedExternalState) {
                  yield* persistProgress(input, { stage: "aborted-after-mutation" }).pipe(
                    Effect.ignore,
                  );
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
            // First, so a client that sees the runs rolled back already knows what was left
            // and replay sees durable completion atomically with the rollback events.
            if (input.requestId !== undefined) {
              const { rollbackRequestId, ...threadWithoutRollbackRequestId } = latestThread;
              events.push(
                yield* makeEvent({
                  type: "thread.metadata-updated",
                  threadId: input.threadId,
                  providerInstanceId: latestThread.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...threadWithoutRollbackRequestId,
                    ...(rollbackRequestId !== undefined && rollbackRequestId !== input.requestId
                      ? { rollbackRequestId }
                      : {}),
                    rollbackCompletedRequestId: input.requestId,
                    ...(pending.unrestorableLabels.length > 0
                      ? {
                          rollbackUnrestored: {
                            requestId: input.requestId,
                            repositories: [...pending.unrestorableLabels],
                          },
                        }
                      : {}),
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
                  ...pending.snapshotProviderThread,
                  lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                  updatedAt: now,
                },
              }),
            );
            for (const staleCheckpoint of staleCheckpoints) {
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
            for (const run of runsToRollback) {
              const rootNode = rootNodes.find((candidate) => candidate.id === run.rootNodeId);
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
            return {
              scope,
              thread: threadForCleanup,
              staleCheckpoints,
              runsToRollback,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) => {
            if (isCheckpointRollbackExecutionError(cause)) return cause;
            if (options.mutatedExternalState && options.durableRetryStateSaved) {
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
      if (committed === null) return;

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them.
      const staleScopeCheckpoints = committed.staleCheckpoints.filter(
        (stale) => stale.scopeId === committed.scope.id,
      );
      if (staleScopeCheckpoints.length > 0) {
        yield* checkpoints
          .deleteStaleRefs({ scope: committed.scope, checkpoints: staleScopeCheckpoints })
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
        rootScope: committed.scope,
        thread: committed.thread,
        ordinals: committed.runsToRollback.map((run) => run.ordinal),
      });
    });

    const resumeAfterProviderRewind = Effect.fn("orchestrationV2.checkpointRollback.resumeFiles")(
      function* (
        input: ExecuteInput,
        progress: Extract<EffectOutbox.RollbackProgressV2, { readonly stage: "provider-rewound" }>,
      ) {
        const context = yield* threadCommands
          .withLock(
            input.threadId,
            Effect.suspend(() => projections.getCheckpointRollbackContext(input.threadId, input)),
          )
          .pipe(
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
            }),
            Effect.retry({ times: 2 }),
          );
        if (context === null || isSettledAfterMutation(context.thread, input.requestId)) return;
        const restoreFiles = input.restoreFiles !== false;
        const failPartiallyApplied = (cause?: unknown) =>
          persistProgress(input, { stage: "aborted-after-mutation" }).pipe(
            Effect.ignore,
            Effect.andThen(
              Effect.fail(
                new CheckpointRollbackExecutionError({
                  reason: "rollback-partially-applied",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                  ...(cause === undefined ? {} : { cause }),
                }),
              ),
            ),
          );
        const worktreePath = context.thread.worktreePath;
        const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
        const validation = yield* validateRollbackTarget(input, context, { taskFolder });
        if (!validation.ok) {
          return yield* failPartiallyApplied();
        }
        if (progress.verifiedCreation !== null) {
          const currentCreation = yield* threadCommands
            .withLock(
              input.threadId,
              Effect.suspend(() =>
                projections.verifyImportedThreadRollbackHistory({
                  threadId: input.threadId,
                  historyOrigin: context.thread.historyOrigin,
                  ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                }),
              ),
            )
            .pipe(Effect.retry({ times: 2 }));
          if (
            currentCreation === null ||
            currentCreation.creationSequence !== progress.verifiedCreation.creationSequence ||
            currentCreation.creationEventId !== progress.verifiedCreation.creationEventId
          ) {
            return yield* failPartiallyApplied();
          }
        }
        const { checkpoint, scope } = validation;
        const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
        let unrestorableLabels = progress.unrestorableLabels;
        if (restoreFiles) {
          const isolated = yield* isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
            fileSystem,
            projections,
            projects,
            path,
          });
          if (!isolated) return yield* failPartiallyApplied();
          const plan = yield* resolveRestoreTargets({
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
            restoreFiles,
            thread: context.thread,
            checkpoint,
            scope,
            targetOrdinal,
            hasTaskFolder: taskFolder !== null,
          });
          if (plan.restoreTargets.length === 0) return yield* failPartiallyApplied();
          unrestorableLabels = plan.unrestorableLabels;
          yield* restoreCheckpointFiles({
            input,
            verifiedCreation: progress.verifiedCreation,
            providerRewound: true,
            snapshotProviderThread: progress.snapshotProviderThread,
            unrestorableLabels,
            restoreTargets: plan.restoreTargets,
            scopes: [scope, ...plan.repositories],
          });
        }
        const durableReadyToCommit = yield* persistProgress(input, {
          stage: "ready-to-commit",
          verifiedCreation: progress.verifiedCreation,
          mutatedExternalState: true,
          snapshotProviderThread: progress.snapshotProviderThread,
          unrestorableLabels,
        }).pipe(Effect.catch((cause) => failPartiallyApplied(cause)));
        yield* commitRollback(
          input,
          {
            verifiedCreation: progress.verifiedCreation,
            snapshotProviderThread: progress.snapshotProviderThread,
            unrestorableLabels,
          },
          { mutatedExternalState: true, durableRetryStateSaved: durableReadyToCommit },
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isCheckpointRollbackExecutionError(cause) && cause.reason !== "unexpected-failure"
              ? cause
              : new CheckpointRollbackExecutionError({
                  reason: "rollback-commit-failed",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                  cause: isCheckpointRollbackExecutionError(cause) ? cause.cause : cause,
                }),
          ),
        ),
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (
      input: ExecuteInput,
    ) {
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
      const importedRollbackCheck = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* projections.getCheckpointRollbackContext(input.threadId, input);
          if (
            isSettledBeforeMutation(current.thread, input.requestId) ||
            !isAgentSessionImportThreadId(input.threadId)
          ) {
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
      );
      const { context, verifiedCreation } = importedRollbackCheck;
      if (isSettledBeforeMutation(context.thread, input.requestId)) return;
      const { targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      const validation = yield* validateRollbackTarget(input, context, { taskFolder });
      if (!validation.ok) {
        return yield* new CheckpointRollbackExecutionError({
          reason: validation.reason,
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { providerThread, checkpoint, scope } = validation;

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
      const { repositories, restoreTargets, unrestorableLabels } = yield* resolveRestoreTargets({
        threadId: input.threadId,
        providerThreadId: input.providerThreadId,
        checkpointId: input.checkpointId,
        restoreFiles,
        thread: context.thread,
        checkpoint,
        scope,
        targetOrdinal,
        hasTaskFolder: taskFolder !== null,
      });
      let preparedRestore: PreparedCheckpointRestore | undefined;
      yield* Effect.addFinalizer(() =>
        preparedRestore === undefined ? Effect.void : preparedRestore.cleanup,
      );
      if (restoreFiles) {
        if (restoreTargets.length === 0) return yield* invalidTarget();
        // Preflight-check targets and capture complete recovery snapshots (root + recursive
        // submodules + fidelity metadata) before opening or rewinding provider history.
        preparedRestore = yield* checkpoints.prepareRestore({
          targets: restoreTargets,
          scopes: [scope, ...repositories],
        });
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
        ? yield* persistProgress(input, {
            stage: "mutating-provider",
            verifiedCreation,
          }).pipe(
            Effect.andThen(
              session
                .rollbackThread({
                  providerThread,
                  target: rollbackTarget,
                  providerThreadTurns,
                })
                .pipe(
                  // Once provider rollback is invoked, an error cannot guarantee no remote mutation happened.
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) =>
                      persistProgress(input, { stage: "aborted-after-mutation" }).pipe(
                        Effect.ignore,
                        Effect.andThen(
                          Effect.fail(
                            new CheckpointRollbackExecutionError({
                              reason: "rollback-partially-applied",
                              threadId: input.threadId,
                              providerThreadId: input.providerThreadId,
                              checkpointId: input.checkpointId,
                              cause:
                                Option.getOrUndefined(Cause.findErrorOption(cause)) ??
                                Cause.squash(cause),
                            }),
                          ),
                        ),
                      ),
                  ),
                ),
            ),
            Effect.tap((rewound) =>
              persistProgress(input, {
                stage: "provider-rewound",
                verifiedCreation,
                snapshotProviderThread: rewound.providerThread,
                unrestorableLabels,
              }).pipe(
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
              ),
            ),
          )
        : { providerThread };
      if (restoreFiles) {
        yield* restoreCheckpointFiles({
          input,
          verifiedCreation,
          providerRewound: shouldRollbackProvider,
          snapshotProviderThread: snapshot.providerThread,
          unrestorableLabels,
          restoreTargets,
          scopes: [scope, ...repositories],
          ...(preparedRestore === undefined ? {} : { prepared: preparedRestore }),
        });
      }
      const mutatedExternalState = shouldRollbackProvider || restoreFiles;
      const durableReadyToCommit = mutatedExternalState
        ? yield* persistProgress(input, {
            stage: "ready-to-commit",
            verifiedCreation,
            mutatedExternalState,
            snapshotProviderThread: snapshot.providerThread,
            unrestorableLabels,
          }).pipe(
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
          )
        : false;
      yield* commitRollback(
        input,
        {
          verifiedCreation,
          snapshotProviderThread: snapshot.providerThread,
          unrestorableLabels,
        },
        { mutatedExternalState, durableRetryStateSaved: durableReadyToCommit },
      );
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          const { progress, previouslyAttempted } = yield* loadProgress(input);
          const hasExternalMutationState =
            (progress !== undefined && progress.stage !== "pending") ||
            (progress === undefined && previouslyAttempted);
          const isResumablePostMutation =
            progress?.stage === "ready-to-commit" || progress?.stage === "provider-rewound";
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId).pipe(
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
            }),
            Effect.mapError((cause) =>
              !hasExternalMutationState
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: isResumablePostMutation
                      ? "rollback-commit-failed"
                      : "rollback-partially-applied",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          );
          if (thread === null || isSettledAfterMutation(thread, input.requestId)) return;

          if (progress === undefined && previouslyAttempted) {
            // A legacy outbox row without progress that was already attempted may have mutated state.
            yield* persistProgress(input, { stage: "aborted-after-mutation" }).pipe(Effect.ignore);
            return yield* new CheckpointRollbackExecutionError({
              reason: "rollback-partially-applied",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }

          if (progress !== undefined && progress.stage !== "pending") {
            if (
              progress.stage === "aborted-after-mutation" ||
              progress.stage === "mutating-provider" ||
              progress.stage === "mutating-files" ||
              progress.stage === "recording-failure"
            ) {
              return yield* new CheckpointRollbackExecutionError({
                reason: "rollback-partially-applied",
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
              });
            }
            if (progress.stage === "ready-to-commit") {
              const resumeCommit = commitRollback(
                input,
                {
                  verifiedCreation: progress.verifiedCreation,
                  snapshotProviderThread: progress.snapshotProviderThread,
                  unrestorableLabels: progress.unrestorableLabels,
                },
                {
                  mutatedExternalState: progress.mutatedExternalState,
                  durableRetryStateSaved: true,
                },
              );
              if (thread.worktreePath === null) return yield* resumeCommit;
              return yield* withWorkspaceLease(path.resolve(thread.worktreePath), resumeCommit);
            }
            const resumeFiles = resumeAfterProviderRewind(input, progress);
            if (thread.worktreePath === null) return yield* resumeFiles;
            const worktreePath = path.resolve(thread.worktreePath);
            const leased = withWorkspaceLease(worktreePath, resumeFiles);
            return yield* input.restoreFiles === false
              ? leased
              : withCheckpointRestoreReservation(fileSystem, path, worktreePath, leased);
          }

          if (isSettledBeforeMutation(thread, input.requestId)) return;
          if (progress === undefined && progressKey(input) !== undefined) {
            // Stamp an unclaimed legacy row before executing so pre-mutation retries stay distinguishable.
            yield* persistProgress(input, { stage: "pending" });
          }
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
