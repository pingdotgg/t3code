import {
  CommandId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ThreadId,
  type ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  OrchestratorDispatchError,
  threadHasUnfinishedWork,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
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
      readonly expectedProjectId?: ProjectId | undefined;
      readonly expectedWorktreePath?: string | null | undefined;
      readonly preservePendingDeferredMove?: boolean | undefined;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly cwd: string },
      ThreadWorkspaceError
    >;
    readonly moveWorkspaceForAgent: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
      readonly byOwnAgent?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly cwd: string | null;
        readonly movesWhenTurnEnds: boolean;
      },
      ThreadWorkspaceError
    >;
    /**
     * Turns a No project thread's folder into a project, in place, and moves the other
     * threads in that folder with it, except side chats. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
    readonly promoteForAgent: (input: {
      readonly threadId: ThreadId;
      readonly byOwnAgent?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId | null;
        readonly promotesWhenTurnEnds: boolean;
      },
      ThreadWorkspaceError
    >;
  }
>()("t3/project/ThreadWorkspaceService") {}

const DEFERRED_WORKSPACE_WAIT = Duration.minutes(10);

const make = Effect.gen(function* () {
  const layerScope = yield* Effect.scope;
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
  const moves = yield* KeyedLock.make<ThreadId>();
  let nextDeferredToken = 0;
  const deferredTokens = new Map<ThreadId, number>();
  const issueDeferredToken = (threadId: ThreadId) => {
    const token = ++nextDeferredToken;
    deferredTokens.set(threadId, token);
    return token;
  };
  const invalidateDeferredToken = (threadId: ThreadId) => {
    ++nextDeferredToken;
    deferredTokens.delete(threadId);
  };
  const clearDeferredToken = (threadId: ThreadId, token: number) => {
    if (deferredTokens.get(threadId) === token) {
      deferredTokens.delete(threadId);
    }
  };
  const isCurrentDeferredToken = (threadId: ThreadId, token: number) =>
    deferredTokens.get(threadId) === token;

  const validatePromote = Effect.fn("ThreadWorkspaceService.validatePromote")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* threads.getThreadShell(threadId).pipe(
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
    return { thread, folder, moveSet };
  });

  const executePromoteUnlocked = Effect.fn("ThreadWorkspaceService.executePromoteUnlocked")(
    function* (
      thread: OrchestrationV2ThreadShell,
      folder: string,
      moveSet: Map<ThreadId, OrchestrationV2ThreadShell>,
    ) {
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
    },
  );

  const promoteUnlocked = Effect.fn("ThreadWorkspaceService.promoteUnlocked")(function* (
    threadId: ThreadId,
  ) {
    const { thread, folder, moveSet } = yield* validatePromote(threadId);
    for (const candidate of moveSet.values()) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
        .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
      if (threadHasUnfinishedWork(records)) {
        return yield* new ThreadWorkspaceError({
          reason: `"${candidate.title}" is still working. Finish or stop it first.`,
        });
      }
    }
    return yield* executePromoteUnlocked(thread, folder, moveSet);
  });

  const promote: ThreadWorkspaceService["Service"]["promote"] = Effect.fn(
    "ThreadWorkspaceService.promote",
  )(
    (input) => {
      invalidateDeferredToken(input.threadId);
      return promoteUnlocked(input.threadId);
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  const promoteAfterTurnEnds = (threadId: ThreadId, afterSequence: number) => {
    const token = issueDeferredToken(threadId);
    const tryPromote = Effect.fn("ThreadWorkspaceService.tryDeferredPromote")(function* () {
      if (!isCurrentDeferredToken(threadId, token)) return true;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs", "runtimeRequests"], { turnItemTypes: [] })
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null) return true;
      if (threadHasUnfinishedWork(records)) return false;
      if (!isCurrentDeferredToken(threadId, token)) return true;
      yield* promote({ threadId }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("thread-workspace.deferred-promote-failed", { threadId, cause }),
        ),
      );
      return true;
    });
    return Stream.fromEffect(tryPromote()).pipe(
      Stream.concat(
        threads
          .streamStoredEventsFrom({ threadId, afterSequence })
          .pipe(Stream.mapEffect(() => tryPromote())),
      ),
      Stream.filter((done) => done),
      Stream.runHead,
      Effect.timeoutOption(DEFERRED_WORKSPACE_WAIT),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Effect.sync(() => clearDeferredToken(threadId, token))),
      Effect.forkIn(layerScope),
    );
  };

  const promoteForAgent: ThreadWorkspaceService["Service"]["promoteForAgent"] = Effect.fn(
    "ThreadWorkspaceService.promoteForAgent",
  )(
    function* (input) {
      const { thread, folder, moveSet } = yield* validatePromote(input.threadId);
      invalidateDeferredToken(input.threadId);
      let selfBusy = false;
      for (const candidate of moveSet.values()) {
        const records = yield* threads
          .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
          .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
        if (threadHasUnfinishedWork(records)) {
          if (candidate.id === input.threadId && input.byOwnAgent === true) {
            selfBusy = true;
            continue;
          }
          return yield* new ThreadWorkspaceError({
            reason: `"${candidate.title}" is still working. Finish or stop it first.`,
          });
        }
      }
      if (!selfBusy) {
        const result = yield* executePromoteUnlocked(thread, folder, moveSet);
        return { projectId: result.projectId, promotesWhenTurnEnds: false };
      }
      const existing = yield* projects
        .getByWorkspaceRoot(folder)
        .pipe(Effect.mapError(fail("Could not read the destination project.")));
      const afterSequence = yield* threads
        .getThreadEventSequence(input.threadId)
        .pipe(Effect.mapError(fail("Could not watch the thread for turn completion.")));
      yield* promoteAfterTurnEnds(input.threadId, afterSequence);
      return {
        projectId: Option.isSome(existing) ? existing.value.id : null,
        promotesWhenTurnEnds: true,
      };
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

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

  const planMove = Effect.fn("ThreadWorkspaceService.planMove")(function* ({
    threadId,
    target,
  }: {
    readonly threadId: ThreadId;
    readonly target: ThreadWorkspaceDestination;
  }) {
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
    const blocker = yield* threads
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      })
      .pipe(
        Effect.flatMap(threads.getWorkspaceMoveBlocker),
        Effect.mapError(fail("Could not read the thread's activity.")),
      );
    const projectId =
      target.type === "scratch"
        ? (yield* managedFolders.ensureScratchProject.pipe(
            Effect.mapError(fail("Could not open No project.")),
          )).projectId
        : target.type === "project"
          ? target.projectId
          : thread.projectId;
    const project = Option.getOrUndefined(
      yield* projects.getById(projectId).pipe(Effect.mapError(fail("Could not read the project."))),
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
    let rooted: ReadonlyArray<OrchestrationV2ThreadShell> = [];
    if (directoryTarget?.type === "project-directory") {
      if (isScratch || thread.worktreePath !== null) {
        return yield* new ThreadWorkspaceError({
          reason: "This thread does not use the project directory.",
        });
      }
      // A capture can still read the project's tracked folders after its thread is archived.
      rooted = yield* threads.getShellSnapshot({ projectId }).pipe(
        Effect.map(({ threads: activeThreads, archivedThreads }) =>
          [...activeThreads, ...archivedThreads].filter(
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
                .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], {
                  turnItemTypes: [],
                })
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
    }
    let resolvedDirectoryPath: string | null = null;
    if (directoryTarget?.type === "directory") {
      resolvedDirectoryPath = yield* fileSystem
        .realPath(directoryTarget.path)
        .pipe(
          Effect.mapError(
            fail(`The destination directory is unavailable: ${directoryTarget.path}`),
          ),
        );
    }
    let existingScratchPath: string | null = null;
    if (resolvedDirectoryPath === null && directoryTarget === null && isScratch) {
      if (thread.projectId === projectId && thread.worktreePath !== null) {
        const existingPath = thread.worktreePath;
        const exists = yield* fileSystem.stat(existingPath).pipe(
          Effect.map((stat) => stat.type === "Directory"),
          Effect.catch((error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(false)
              : Effect.fail(
                  new ThreadWorkspaceError({
                    reason: `Could not check the thread's folder: ${existingPath}`,
                    cause: error,
                  }),
                ),
          ),
        );
        if (exists) existingScratchPath = existingPath;
      }
    }
    return {
      thread,
      projectId,
      project,
      isScratch,
      directoryTarget,
      rooted,
      resolvedDirectoryPath,
      existingScratchPath,
      blocker,
    };
  });

  const executePlannedMove = Effect.fn("ThreadWorkspaceService.executePlannedMove")(function* (
    plan: Effect.Success<ReturnType<typeof planMove>>,
  ) {
    const {
      thread,
      projectId,
      project,
      isScratch,
      directoryTarget,
      rooted,
      resolvedDirectoryPath,
      existingScratchPath,
    } = plan;
    if (directoryTarget?.type === "project-directory") {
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
    let worktreePath: string | null = resolvedDirectoryPath;
    if (worktreePath === null && isScratch) {
      worktreePath =
        existingScratchPath ??
        (yield* managedFolders
          .folderForThread({ threadId: thread.id, projectId, text: thread.title })
          .pipe(
            Effect.map(Option.getOrNull),
            Effect.filterOrFail(
              (folder) => folder !== null,
              () => new ThreadWorkspaceError({ reason: "Could not create a No project folder." }),
            ),
            Effect.mapError(fail("Could not create a No project folder.")),
          ));
    }
    const commandId = CommandId.make(`thread-workspace-move:${yield* randomId}`);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* threads
          .dispatch({
            type: "thread.workspace.move",
            commandId,
            threadId: thread.id,
            projectId,
            worktreePath,
            expectedProjectId: thread.projectId,
            expectedWorktreePath: thread.worktreePath,
          })
          .pipe(Effect.mapError(workspaceFailure("Could not change the thread's workspace.")));
        yield* scheduledTasks
          .moveThreadTasks({ threadIds: [thread.id], projectId })
          .pipe(
            Effect.mapError(
              fail(
                "The thread moved, but its scheduled tasks could not be updated. Retry the move.",
              ),
            ),
          );
      }),
    );
    return { projectId, cwd: worktreePath ?? project.workspaceRoot };
  });

  const moveBlockerError = (blocker: "unfinished-work" | "checkpoint-capture") =>
    new ThreadWorkspaceError({
      reason:
        blocker === "unfinished-work"
          ? "Finish or stop the thread's current work before moving it."
          : "This thread is still saving a checkpoint. Try again after it finishes.",
    });

  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(
    function* (input) {
      if (input.preservePendingDeferredMove === true) {
        if (deferredTokens.has(input.threadId)) {
          return yield* new ThreadWorkspaceError({
            reason: "A workspace change is already pending for this thread.",
          });
        }
      } else {
        invalidateDeferredToken(input.threadId);
      }
      const plan = yield* planMove(input);
      if (
        (input.expectedProjectId !== undefined &&
          plan.thread.projectId !== input.expectedProjectId) ||
        (input.expectedWorktreePath !== undefined &&
          plan.thread.worktreePath !== input.expectedWorktreePath)
      ) {
        return yield* new ThreadWorkspaceError({
          reason: "This thread's workspace already changed.",
        });
      }
      if (plan.blocker !== null) {
        return yield* moveBlockerError(plan.blocker);
      }
      return yield* executePlannedMove(plan);
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  const readWorkspaceMoveBlocker = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs", "runtimeRequests"], { turnItemTypes: [] }).pipe(
      Effect.flatMap(threads.getWorkspaceMoveBlocker),
      Effect.orElseSucceed(() => null),
    );

  const moveAfterTurnEnds = (
    threadId: ThreadId,
    target: ThreadWorkspaceDestination,
    afterSequence: number,
  ) => {
    const token = issueDeferredToken(threadId);
    const tryMove = Effect.fn("ThreadWorkspaceService.tryDeferredMove")(function* () {
      if (!isCurrentDeferredToken(threadId, token)) return true;
      let blocker = yield* readWorkspaceMoveBlocker(threadId);
      while (blocker === "checkpoint-capture") {
        // Checkpoint capture settles in the outbox after events commit without emitting a later thread event.
        const settled = yield* threads.awaitUnsettledCheckpointCaptures(threadId).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Effect.logWarning("thread-workspace.deferred-move-failed", { threadId, cause }).pipe(
              Effect.as(false),
            ),
          ),
        );
        if (!settled || !isCurrentDeferredToken(threadId, token)) return true;
        blocker = yield* readWorkspaceMoveBlocker(threadId);
      }
      if (blocker === "unfinished-work") {
        return false;
      }
      if (!isCurrentDeferredToken(threadId, token)) return true;
      yield* moveWorkspace({ threadId, target }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("thread-workspace.deferred-move-failed", { threadId, cause }),
        ),
      );
      return true;
    });
    return Stream.fromEffect(tryMove()).pipe(
      Stream.concat(
        threads
          .streamStoredEventsFrom({ threadId, afterSequence })
          .pipe(Stream.mapEffect(() => tryMove())),
      ),
      Stream.filter((done) => done),
      Stream.runHead,
      Effect.timeoutOption(DEFERRED_WORKSPACE_WAIT),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Effect.sync(() => clearDeferredToken(threadId, token))),
      Effect.forkIn(layerScope),
    );
  };

  const moveWorkspaceForAgent: ThreadWorkspaceService["Service"]["moveWorkspaceForAgent"] =
    Effect.fn("ThreadWorkspaceService.moveWorkspaceForAgent")(
      function* (input) {
        const plan = yield* planMove(input);
        invalidateDeferredToken(input.threadId);
        if (plan.blocker === null) {
          const moved = yield* executePlannedMove(plan);
          return { ...moved, movesWhenTurnEnds: false };
        }
        if (input.byOwnAgent !== true || plan.blocker !== "unfinished-work") {
          return yield* moveBlockerError(plan.blocker);
        }
        const afterSequence = yield* threads
          .getThreadEventSequence(input.threadId)
          .pipe(Effect.mapError(fail("Could not watch the thread for turn completion.")));
        yield* moveAfterTurnEnds(input.threadId, input.target, afterSequence);
        const plannedCwd =
          plan.directoryTarget?.type === "project-directory"
            ? plan.directoryTarget.path
            : plan.isScratch &&
                plan.resolvedDirectoryPath === null &&
                plan.existingScratchPath === null
              ? null
              : (plan.resolvedDirectoryPath ??
                plan.existingScratchPath ??
                plan.project.workspaceRoot);
        return { projectId: plan.projectId, cwd: plannedCwd, movesWhenTurnEnds: true };
      },
      (effect, input) => moves.withLock(input.threadId, effect),
    );

  return ThreadWorkspaceService.of({
    promote,
    promoteForAgent,
    moveWorkspace,
    moveWorkspaceForAgent,
  });
});

export const layer = Layer.effect(ThreadWorkspaceService, make);
