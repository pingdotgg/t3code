import * as WorkspaceRestore from "../workspace/WorkspaceRestore.ts";
import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  type OrchestrationV2DomainEvent,
  type Project,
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
import { ThreadWorktreeRestore } from "../workspace/ThreadWorktreeRestore.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
  withWorkspaceLeases,
} from "../workspace/workspaceLease.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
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

export class CheckpointRollbackExecutionError extends Schema.TaggedError<
  CheckpointRollbackExecutionError,
  { readonly brand: unique symbol }
>()("CheckpointRollbackExecutionError", {
  reason: Schema.Literals([
    "rollback-target-invalid",
    "active-provider-changed",
    "provider-turn-unavailable",
    "unexpected-failure",
    "shared-workspace",
  ]),
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  checkpointId: CheckpointId,
  cause: Schema.optional(Schema.Defect()),
}) {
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
  | WorkspaceFolders.WorkspaceFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const workspaceRestore = yield* Effect.serviceOption(WorkspaceRestore.WorkspaceRestore);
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
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const worktreeRestore = yield* Effect.serviceOption(ThreadWorktreeRestore);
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
        workspaceFolders,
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

      const recordRecreatedWorktree = (recreatedPath: string, project?: Project) =>
        Option.isNone(worktreeRestore)
          ? Effect.void
          : worktreeRestore.value
              .takeRecreated(input.threadId, {
                action: "record",
                projectId: context.thread.projectId,
                worktreePath: recreatedPath,
                ...(project === undefined ? {} : { project }),
              })
              .pipe(Effect.asVoid);

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      if (context.thread.workspace === undefined && taskFolder !== null && branch != null) {
        yield* ensureProviderCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          ...(worktreePath === null
            ? {}
            : { beforeRecreate: () => recordRecreatedWorktree(worktreePath) }),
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
      } else if (context.thread.workspace === undefined && worktreePath != null && branch != null) {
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
          const projectRow = yield* projects.get(context.thread.projectId);
          if (Option.isSome(projectRow)) {
            const project = ProjectStore.projectFromRow(projectRow.value);
            const recreate = gitWorkflow
              .pruneWorktrees({ cwd: project.workspaceRoot })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: project.workspaceRoot, refName: branch, path: worktreePath },
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
              );
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              yield* recordRecreatedWorktree(worktreePath, project);
              // Set aside, not removed: a checkout that fails puts the folder and its files back.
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
              yield* recordRecreatedWorktree(worktreePath, project);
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
              candidate.status !== "stale" &&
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
      const providerRollbackRequired = runsToRollback.length > 0 && !providerNeverStarted;
      // A provider that cannot truncate replaces its native conversation anyway. A cold session
      // would only be started to throw that session away, so reset the thread without opening it.
      const providerCanTruncate =
        context.providerSession?.capabilities.checkpointing.providerCanRollbackConversation ?? true;
      const openProviderSession =
        providerRollbackRequired &&
        (providerCanTruncate ||
          (yield* sessions.isLive(providerThread.providerSessionId).pipe(
            // A manager mock without `isLive` must not decide this; assume live and open.
            Effect.catchCause(() => Effect.succeed(true)),
          )));
      // A skipped open never checks compatibility itself; the checkout was still recreated.
      if (!openProviderSession) yield* ensureProviderCanOpen;
      const existingSession = context.providerSession;
      const session = openProviderSession
        ? yield* sessions.open({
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
                  initialProviderItemIdentityVersion:
                    providerThread.nativeMetadata.itemIdentityVersion,
                }),
          })
        : undefined;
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
      const finishRollback = Effect.gen(function* () {
        let snapshot: { readonly providerThread: typeof providerThread };
        if (runsToRollback.length === 0 || providerNeverStarted) {
          snapshot = { providerThread };
        } else if (session !== undefined) {
          snapshot = yield* session.rollbackThread({
            providerThread,
            target: rollbackTarget,
            runtimePolicy: resolvedRuntimePolicy,
            providerThreadTurns,
          });
        } else {
          // The session stays cold; the next turn starts a fresh native conversation.
          const now = yield* DateTime.now;
          snapshot = {
            providerThread: {
              ...providerThread,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              updatedAt: now,
            },
          };
        }
        if (restoreFiles && scope.workspace === undefined)
          yield* checkpoints.restore({ targets: restoreTargets, scopes: [scope, ...repositories] });
        const rootNodesById = new Map(context.rootNodes.map((node) => [node.id, node]));
        // Lock against full-row thread writes that could restore the old native session after rollback.
        yield* threadCommands.withLock(
          input.threadId,
          Effect.gen(function* () {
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
            if (input.requestId !== undefined && unrestorable.length > 0) {
              const thread = yield* projections.getThread(input.threadId);
              events.push(
                yield* makeEvent({
                  type: "thread.metadata-updated",
                  threadId: input.threadId,
                  providerInstanceId: thread.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...thread,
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
            const handoffsToClear = [
              ...(rewindHandoff === undefined ? [] : [rewindHandoff]),
              ...(context.discardedInlineHandoffs ?? []).filter(
                (candidate) => candidate.id !== rewindHandoff?.id,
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
                    toProviderThreadId: snapshot.providerThread.id,
                    updatedAt: now,
                  },
                }),
              );
            }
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
            // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
            for (const plan of context.discardedPlans ?? []) {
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
            for (const run of runsToRollback) {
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
          }),
        );
      });
      if (input.restoreFiles !== false && scope.workspace !== undefined) {
        if (Option.isNone(workspaceRestore))
          return yield* new CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
            cause: "Workspace restore service unavailable.",
          });
        yield* workspaceRestore.value.run(
          { threadId: input.threadId, workspace: scope.workspace, checkpoint },
          finishRollback,
        );
      } else yield* finishRollback;

      // Ref deletion takes the folder lock and can wait for an in-flight capture.
      const staleScopeCheckpoints = staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      yield* Effect.all(
        [
          staleScopeCheckpoints.length === 0
            ? Effect.void
            : checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Edit from here kept stale checkpoint refs", {
                    threadId: input.threadId,
                    cause,
                  }),
                ),
              ),
          checkpoints.discardRepositorySnapshots({
            rootScope: scope,
            thread: context.thread,
            ordinals: runsToRollback.map((run) => run.ordinal),
          }),
        ],
        { concurrency: 2, discard: true },
      );
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          const taskFolder =
            thread.workspace === undefined && thread.worktreePath !== null
              ? yield* taskFolders.find(thread.worktreePath)
              : null;
          const rollback =
            thread.workspace !== undefined
              ? withWorkspaceLeases(
                  thread.workspace.resources.map((resource) => `checkout:${resource.checkoutRoot}`),
                  withWorkspaceLeases(
                    thread.workspace.resources.map((resource) => resource.checkoutRoot),
                    execute(input),
                  ),
                )
              : thread.worktreePath === null
                ? execute(input)
                : withWorkspaceLease(path.resolve(thread.worktreePath), execute(input));
          const roots =
            thread.workspace?.resources.map((resource) => resource.checkoutRoot) ??
            (taskFolder === null
              ? thread.worktreePath === null
                ? []
                : [path.resolve(thread.worktreePath)]
              : [
                  taskFolder.root,
                  taskFolder.projectPath,
                  ...taskFolder.repositories.map((repository) => repository.worktreePath),
                ]);
          yield* input.restoreFiles === false || roots.length === 0
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, roots, rollback);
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
