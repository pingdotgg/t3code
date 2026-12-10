import {
  CommandId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ThreadId,
  type ThreadWorkspaceMoveInput,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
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
const isRejected = Schema.is(OrchestratorCommandPreviouslyRejectedError);
const workspaceChanged = "The thread's workspace changed. Choose the destination again.";
const workspaceFailure = (fallback: string) => (cause: unknown) => {
  let reason = fallback;
  if (isProjectInvalid(cause)) reason = cause.detail;
  else if (isDispatchError(cause) && typeof cause.cause === "string") {
    reason = userFacingDispatchErrorMessage(cause.cause) ?? fallback;
  } else if (isRejected(cause) && cause.commandType === "thread.workspace.move") {
    reason = workspaceChanged;
  }
  return new ThreadWorkspaceError({ reason, cause });
};

export class ThreadWorkspaceService extends Context.Service<
  ThreadWorkspaceService,
  {
    readonly moveWorkspace: (
      input: ThreadWorkspaceMoveInput,
    ) => Effect.Effect<
      { readonly projectId: ProjectId; readonly cwd: string },
      ThreadWorkspaceError
    >;
    /**
     * Turns a No project thread's folder into a project, in place, and moves every
     * thread working in that folder into it. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
  }
>()("t3/project/ThreadWorkspaceService") {}

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitWorkflow.GitWorkflowService;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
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
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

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
  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(
    function* ({ threadId, target, expectedSource }) {
      const thread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(fail("Could not read the thread.")));
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
      }
      const source = Option.getOrUndefined(
        yield* projects
          .getById(thread.projectId)
          .pipe(Effect.mapError(fail("Could not read the thread's project."))),
      );
      if (
        source === undefined ||
        (expectedSource !== undefined &&
          (thread.projectId !== expectedSource.projectId ||
            thread.worktreePath !== expectedSource.worktreePath ||
            source.workspaceRoot !== expectedSource.workspaceRoot))
      ) {
        return yield* new ThreadWorkspaceError({ reason: workspaceChanged });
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
      const blocker = yield* threads
        .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
          turnItemTypes: [],
        })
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
      const project =
        projectId === thread.projectId
          ? source
          : Option.getOrUndefined(
              yield* projects
                .getById(projectId)
                .pipe(Effect.mapError(fail("Could not read the project."))),
            );
      if (project === undefined || project.archivedAt != null) {
        return yield* new ThreadWorkspaceError({
          reason: "The destination project is unavailable.",
        });
      }
      if (
        target.type === "project" &&
        target.expectedWorkspaceRoot !== undefined &&
        target.expectedWorkspaceRoot !== project.workspaceRoot
      ) {
        return yield* new ThreadWorkspaceError({
          reason: "The destination folder changed. Choose the destination again.",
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
        const branch = yield* git
          .currentBranch(directoryTarget.path)
          .pipe(Effect.mapError(fail("Could not read the destination branch.")));
        // ProjectService checks the missing root under its project lock. Keep the
        // approving thread in that project until the folder change commits.
        const repaired = yield* threadCommands.withLock(
          threadId,
          Effect.gen(function* () {
            const current = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(fail("Could not read the thread.")));
            if (
              current?.projectId !== projectId ||
              current.worktreePath !== null ||
              current.archivedAt !== null ||
              current.deletedAt !== null
            ) {
              return yield* new ThreadWorkspaceError({ reason: workspaceChanged });
            }
            return yield* projects
              .update({
                commandId: CommandId.make(`repair-project-directory:${yield* randomId}`),
                projectId,
                workspaceRoot: directoryTarget.path,
                expectedMissingWorkspaceRoot: project.workspaceRoot,
              })
              .pipe(Effect.mapError(workspaceFailure("Could not change the project folder.")));
          }),
        );
        for (const candidate of rooted) {
          yield* threads
            .dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make(`repair-project-directory-session:${yield* randomId}`),
              threadId: candidate.id,
              projectId,
              worktreePath: null,
              branch,
              projectDirectoryRepaired: true,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
              expectedSourceRoot: repaired.workspaceRoot,
              expectedDestinationRoot: repaired.workspaceRoot,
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
      const worktreePath = yield* Effect.gen(function* () {
        if (directoryTarget?.type === "directory") {
          return yield* fileSystem
            .realPath(directoryTarget.path)
            .pipe(
              Effect.mapError(
                fail(`The destination directory is unavailable: ${directoryTarget.path}`),
              ),
            );
        }
        if (!isScratch) return null;
        if (thread.projectId === projectId && thread.worktreePath !== null) {
          const worktreePath = thread.worktreePath;
          const exists = yield* fileSystem.stat(worktreePath).pipe(
            Effect.map((stat) => stat.type === "Directory"),
            Effect.catch((error) =>
              error.reason._tag === "NotFound"
                ? Effect.succeed(false)
                : Effect.fail(
                    new ThreadWorkspaceError({
                      reason: `Could not check the thread's folder: ${worktreePath}`,
                      cause: error,
                    }),
                  ),
            ),
          );
          if (exists) return worktreePath;
        }
        return yield* managedFolders
          .folderForThread({ threadId, projectId, text: thread.title })
          .pipe(
            Effect.map(Option.getOrNull),
            Effect.filterOrFail(
              (folder) => folder !== null,
              () => new ThreadWorkspaceError({ reason: "Could not create a No project folder." }),
            ),
            Effect.mapError(fail("Could not create a No project folder.")),
          );
      });
      const cwd = worktreePath ?? project.workspaceRoot;
      const branch = yield* git
        .currentBranch(cwd)
        .pipe(Effect.mapError(fail("Could not read the destination branch.")));
      const commandId = CommandId.make(`thread-workspace-move:${yield* randomId}`);
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* threads
            .dispatch({
              type: "thread.workspace.move",
              commandId,
              threadId,
              projectId,
              worktreePath,
              branch,
              expectedProjectId: thread.projectId,
              expectedWorktreePath: thread.worktreePath,
              expectedSourceRoot: source.workspaceRoot,
              expectedDestinationRoot: project.workspaceRoot,
            })
            .pipe(Effect.mapError(workspaceFailure("Could not change the thread's workspace.")));
          yield* scheduledTasks
            .moveThreadTasks({ threadIds: [threadId], projectId })
            .pipe(
              Effect.mapError(
                fail(
                  "The thread moved, but its scheduled tasks could not be updated. Retry the move.",
                ),
              ),
            );
        }),
      );
      return { projectId, cwd };
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  return ThreadWorkspaceService.of({ promote, moveWorkspace });
});

export const layer = Layer.effect(ThreadWorkspaceService, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
