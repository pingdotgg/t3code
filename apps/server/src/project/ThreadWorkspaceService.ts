import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ThreadWorkspaceDestination } from "@t3tools/contracts/rpc";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  OrchestratorDispatchError,
  projectMoveActivity,
  threadHasUnfinishedWork,
  UNFINISHED_WORK_RECORD_FILTER,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { isUnreachableFolder } from "../workspace/WorkspacePaths.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

// Project refusals and the orchestrator's own string rejections are written for users;
// wrapped lower-level failures are not.
const isProjectInvalid = Schema.is(ProjectService.ProjectInvalidError);
const isDispatchError = Schema.is(OrchestratorDispatchError);
const workspaceFailure = (fallback: string) => (cause: unknown) =>
  new ThreadWorkspaceError({
    reason: isProjectInvalid(cause)
      ? cause.detail
      : isDispatchError(cause) && typeof cause.cause === "string"
        ? (userFacingDispatchErrorMessage(cause.cause) ?? fallback)
        : fallback,
    cause,
  });

export class ThreadWorkspaceService extends Context.Service<
  ThreadWorkspaceService,
  {
    readonly moveWorkspace: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly cwd: string; readonly deferred?: true },
      ThreadWorkspaceError
    >;
    /**
     * Turns a No project thread's folder into a project, in place, and moves the other
     * threads in that folder with it, except side chats. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
  }
>()("t3/project/ThreadWorkspaceService") {}

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));

  const fail = (reason: string) => (cause: unknown) => new ThreadWorkspaceError({ reason, cause });

  const promote: ThreadWorkspaceService["Service"]["promote"] = Effect.fn(
    "ThreadWorkspaceService.promote",
  )(function* (input) {
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ThreadWorkspaceError({ reason: "Thread not found." }),
      ),
    );
    if (thread.lineage.sideChat) {
      return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
    }
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));
    const folder = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
    const isScratch = yield* managedFolders.isScratchProject(thread.projectId);
    // A thread already rooted at its folder is a partial earlier promotion; finish it.
    const alreadyPromoted =
      Option.isSome(project) && project.value.workspaceRoot === folder && !isScratch;
    if (
      folder === undefined ||
      scratchRoot === undefined ||
      (yield* realPath(path.dirname(folder))) !== (yield* realPath(scratchRoot)) ||
      !(isScratch || alreadyPromoted)
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "Only a No project thread with its own folder can become a project.",
      });
    }

    const snapshot = yield* Effect.flatten(
      threads.readShellSnapshot({ worktreePath: folder }),
    ).pipe(Effect.mapError(fail("Could not read the threads in this folder.")));
    const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (isScratch) moveSet.set(thread.id, thread);
    for (const candidate of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (candidate.lineage.sideChat) continue;
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

    for (const candidate of moveSet.values()) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], UNFINISHED_WORK_RECORD_FILTER)
        .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
      if (threadHasUnfinishedWork(records)) {
        return yield* new ThreadWorkspaceError({
          reason: `"${candidate.title}" is still working. Finish or stop it first.`,
        });
      }
    }

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const projectId = yield* createProject(thread.title, folder);
        yield* scheduledTasks
          .moveThreadTasks({ threadIds: [...moveSet.keys()], projectId })
          .pipe(Effect.mapError(fail("Could not move the thread's scheduled tasks.")));
        for (const candidate of moveSet.values()) {
          const commandId = CommandId.make(`scratch-promotion:${yield* randomId}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-folder",
              commandId,
              threadId: candidate.id,
              projectId,
            })
            .pipe(Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)));
        }
        return { projectId };
      }),
    );
  });

  const randomId = random.uuidV4();

  // bootstrap returns the project that already owns the folder, so retries reuse it.
  const createProject = Effect.fn("ThreadWorkspaceService.createProject")(function* (
    title: string,
    workspaceRoot: string,
  ) {
    const id = yield* randomId;
    return yield* projects
      .bootstrap({
        commandId: CommandId.make(`scratch-promotion-project:${id}`),
        projectId: ProjectId.make(id),
        title,
        workspaceRoot,
      })
      .pipe(
        Effect.map(({ project }) => project.id),
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) => Effect.succeed(conflict.conflictingProjectId),
        }),
        Effect.mapError(fail("Could not create the project.")),
      );
  });

  const moves = yield* KeyedLock.make<ThreadId>();
  const events = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pending = yield* FiberMap.make<ThreadId>();

  const commitMove = Effect.fn("ThreadWorkspaceService.commitMove")(function* (
    thread: Pick<OrchestrationV2ThreadShell, "id" | "projectId" | "worktreePath">,
    projectId: ProjectId,
    worktreePath: string | null,
    afterTurn?: "request" | "apply" | "cancel" | "fail",
  ) {
    const threadId = thread.id;
    const result = yield* threads
      .dispatch({
        type: "thread.workspace.move",
        commandId: CommandId.make(`thread-workspace-move:${yield* randomId}`),
        threadId,
        projectId,
        worktreePath,
        afterTurn,
        expectedProjectId: thread.projectId,
        expectedWorktreePath: thread.worktreePath,
      })
      .pipe(Effect.mapError(workspaceFailure("Could not change the thread's workspace.")));
    const deferred = result.storedEvents.some(
      ({ event }) =>
        event.type === "thread.metadata-updated" && event.payload.pendingProjectMove !== undefined,
    );
    if (!deferred && afterTurn !== "cancel" && thread.projectId !== projectId) {
      yield* scheduledTasks.notifyThreadTasksMoved;
    }
    return deferred;
  }, Effect.uninterruptible);

  const finishMove = Effect.fn("ThreadWorkspaceService.finishMove")(
    function* (threadId: ThreadId) {
      while (true) {
        // Capture the cursor before reading so a turn ending during the read cannot be missed.
        const afterSequence = yield* events.latestSequence({ threadId });
        const records = yield* threads.getThreadRecords(
          threadId,
          ["runs", "runtimeRequests"],
          projectMoveActivity,
        );
        const { thread } = records;
        const move = thread.pendingProjectMove;
        if (!move || move.failed || thread.archivedAt !== null || thread.deletedAt !== null) return;
        const { projectId } = move;
        if (!threadHasUnfinishedWork(records)) {
          const captures = yield* outbox.listUnsettledCheckpointCaptureIds(threadId);
          if (captures.length > 0) {
            for (const id of captures) yield* outbox.awaitSettled(id);
            // The thread may have changed worktree meanwhile, and a stale one rejects the move.
            continue;
          }
          // Keep the queue blocked on failure. The user can pick another project or cancel.
          const result = yield* moves.withLock(
            threadId,
            commitMove(thread, projectId, null, "apply").pipe(
              Effect.asVoid,
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  const current = yield* threads.getThreadShell(threadId);
                  if (current?.pendingProjectMove?.projectId === projectId) {
                    if (
                      current.projectId !== thread.projectId ||
                      current.worktreePath !== thread.worktreePath
                    )
                      return "retry" as const;
                    yield* commitMove(current, projectId, null, "fail");
                  }
                  yield* Effect.logWarning("Could not apply a pending project move", {
                    threadId,
                    cause,
                  });
                }),
              ),
            ),
          );
          if (result === "retry") continue;
          return;
        }
        yield* events.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" ||
              event.type === "runtime-request.updated" ||
              event.type === "thread.archived" ||
              event.type === "thread.deleted" ||
              event.type === "thread.metadata-updated",
          ),
          Stream.runHead,
        );
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not finish a pending project move", { threadId, cause }),
        ),
        FiberMap.run(pending, threadId),
        Effect.asVoid,
      ),
  );

  for (const threadId of yield* projections
    .getRecoveryThreadIds("workspace-moves")
    .pipe(Effect.orDie)) {
    yield* finishMove(threadId);
  }

  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(
    function* ({ threadId, target }) {
      const thread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(fail("Could not read the thread.")));
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
      }
      if (
        thread.lineage.relationshipToParent === "subagent" ||
        thread.handoff?.state === "pending" ||
        thread.handoff?.state === "departing" ||
        thread.handoff?.state === "departed"
      ) {
        return yield* new ThreadWorkspaceError({
          reason: "This thread cannot change workspace.",
        });
      }
      if (thread.lineage.sideChat && (target.type === "project" || target.type === "scratch")) {
        return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
      }
      if (target.type === "cancel") {
        const current = yield* projects
          .getById(thread.projectId)
          .pipe(Effect.mapError(fail("Could not read the thread's project.")));
        const cwd = thread.worktreePath ?? Option.getOrUndefined(current)?.workspaceRoot;
        if (!cwd)
          return yield* new ThreadWorkspaceError({ reason: "Thread folder is unavailable." });
        yield* commitMove(thread, target.projectId, null, "cancel");
        return { projectId: thread.projectId, cwd };
      }
      const blocker =
        target.type === "project"
          ? null
          : yield* threads
              .getThreadRecords(
                threadId,
                ["runs", "runtimeRequests"],
                UNFINISHED_WORK_RECORD_FILTER,
              )
              .pipe(
                Effect.flatMap(threads.getWorkspaceMoveBlocker),
                Effect.mapError(fail("Could not read the thread's activity.")),
              );
      if (blocker !== null) {
        return yield* new ThreadWorkspaceError({
          reason:
            blocker === "unfinished-work"
              ? "Finish or stop the thread's current work before moving it."
              : "This thread is still saving a checkpoint. Try again after it finishes.",
        });
      }
      const projectId =
        target.type === "scratch"
          ? (yield* managedFolders.ensureScratchProject.pipe(
              Effect.mapError(fail("Could not open No project.")),
            )).projectId
          : target.type === "project"
            ? target.projectId
            : thread.projectId;
      const project = Option.getOrUndefined(
        yield* projects
          .getById(projectId)
          .pipe(Effect.mapError(fail("Could not read the project."))),
      );
      if (project === undefined || project.archivedAt != null) {
        return yield* new ThreadWorkspaceError({
          reason: "The destination project is unavailable.",
        });
      }
      const isScratch = yield* managedFolders.isScratchProject(projectId);
      const directoryTarget =
        target.type === "directory" || target.type === "project-directory"
          ? {
              type: target.type,
              path: expandHomePath(target.path, yield* HostProcess.HomeDirectory),
            }
          : null;
      if (directoryTarget !== null && !path.isAbsolute(directoryTarget.path)) {
        return yield* new ThreadWorkspaceError({
          reason: "Enter an absolute path on the thread's machine.",
        });
      }
      if (directoryTarget?.type === "project-directory") {
        if (isScratch || thread.worktreePath !== null) {
          return yield* new ThreadWorkspaceError({
            reason: "This thread does not use the project directory.",
          });
        }
        // A capture can still read the project's tracked folders after its thread is archived.
        const rooted = yield* threads.getShellSnapshot({ projectId }).pipe(
          Effect.map(({ threads, archivedThreads }) =>
            [...threads, ...archivedThreads].filter(
              (candidate) =>
                candidate.worktreePath === null &&
                candidate.lineage.relationshipToParent !== "subagent",
            ),
          ),
          Effect.mapError(fail("Could not read the project's threads.")),
        );
        for (const candidate of rooted) {
          if (candidate.id === threadId) continue;
          const candidateBlocker = yield* (
            candidate.archivedAt === null
              ? threads
                  .getThreadRecords(
                    candidate.id,
                    ["runs", "runtimeRequests"],
                    UNFINISHED_WORK_RECORD_FILTER,
                  )
                  .pipe(Effect.flatMap(threads.getWorkspaceMoveBlocker))
              : threads
                  .hasUnsettledCheckpointCapture(candidate.id)
                  .pipe(Effect.map((pending) => (pending ? "checkpoint-capture" : null)))
          ).pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
          if (candidateBlocker !== null) {
            return yield* new ThreadWorkspaceError({
              reason:
                candidateBlocker === "unfinished-work"
                  ? `"${candidate.title}" is still working in this project. Finish or stop it first.`
                  : `"${candidate.title}" is still saving a checkpoint. Try again after it finishes.`,
            });
          }
        }
        const repaired = yield* projects
          .update({
            commandId: CommandId.make(`repair-project-directory:${yield* randomId}`),
            projectId,
            workspaceRoot: directoryTarget.path,
            expectedMissingWorkspaceRoot: project.workspaceRoot,
          })
          .pipe(Effect.mapError(workspaceFailure("Could not change the project folder.")));
        for (const candidate of rooted) {
          if (candidate.archivedAt !== null) continue;
          yield* threads
            .dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make(`repair-project-directory-session:${yield* randomId}`),
              threadId: candidate.id,
              projectId,
              worktreePath: null,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("thread-workspace.repair-session-detach-failed", {
                  threadId: candidate.id,
                  cause,
                }),
              ),
            );
        }
        return { projectId, cwd: repaired.workspaceRoot };
      }
      let worktreePath: string | null = null;
      if (directoryTarget?.type === "directory") {
        worktreePath = yield* fileSystem
          .realPath(directoryTarget.path)
          .pipe(
            Effect.mapError(
              fail(`The destination directory is unavailable: ${directoryTarget.path}`),
            ),
          );
      } else if (isScratch) {
        if (thread.projectId === projectId && thread.worktreePath !== null) {
          const existingPath = thread.worktreePath;
          const exists = yield* fileSystem.stat(existingPath).pipe(
            Effect.map((stat) => stat.type === "Directory"),
            Effect.catch((error) =>
              isUnreachableFolder(error)
                ? Effect.succeed(false)
                : Effect.fail(
                    new ThreadWorkspaceError({
                      reason: `Could not check the thread's folder: ${existingPath}`,
                      cause: error,
                    }),
                  ),
            ),
          );
          if (exists) worktreePath = existingPath;
        }
        worktreePath ??= yield* managedFolders
          .folderForThread({ threadId, projectId, text: thread.title })
          .pipe(
            Effect.map(Option.getOrNull),
            Effect.filterOrFail(
              (folder) => folder !== null,
              () => new ThreadWorkspaceError({ reason: "Could not create a No project folder." }),
            ),
            Effect.mapError(fail("Could not create a No project folder.")),
          );
      }
      const deferred = yield* Effect.uninterruptible(
        commitMove(
          thread,
          projectId,
          worktreePath,
          target.type === "project" && !isScratch ? "request" : undefined,
        ).pipe(Effect.tap((deferred) => (deferred ? finishMove(threadId) : Effect.void))),
      );
      return {
        projectId,
        cwd: worktreePath ?? project.workspaceRoot,
        ...(deferred ? { deferred: true as const } : {}),
      };
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  return ThreadWorkspaceService.of({ promote, moveWorkspace });
});

export const layer = Layer.effect(ThreadWorkspaceService, make);
