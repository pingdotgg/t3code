import {
  CommandId,
  GitCommandError,
  GitRefName,
  MessageId,
  type ProjectId,
  TaskFolderError,
  type ThreadId,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpSetupScriptStatus,
} from "@t3tools/contracts";
import {
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
} from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";

const ThreadWorktreePromotionErrorCode = Schema.Literals([
  "thread_not_found",
  "project_not_found",
  "already_in_worktree",
  "promotion_in_progress",
  "invalid_request",
  "operation_failed",
]);
type ThreadWorktreePromotionErrorCode = typeof ThreadWorktreePromotionErrorCode.Type;

type GitRefNameValue = typeof GitRefName.Type;

export class ThreadWorktreePromotionError extends Schema.TaggedError<
  ThreadWorktreePromotionError,
  { readonly brand: unique symbol }
>()("ThreadWorktreePromotionError", {
  code: ThreadWorktreePromotionErrorCode,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

type ThreadWorktreePromotionCaller =
  | { readonly kind: "user" }
  | { readonly kind: "agent"; readonly providerSessionId: string };

interface PromoteThreadToWorktreeInput {
  readonly threadId: ThreadId;
  readonly caller: ThreadWorktreePromotionCaller;
  readonly branch?: GitRefNameValue | undefined;
  readonly baseRef?: GitRefNameValue | undefined;
  readonly startFromOrigin?: boolean | undefined;
  readonly runSetupScript?: boolean | undefined;
  readonly continuationPrompt?: string | undefined;
}

interface PromoteThreadToWorktreeOutcome {
  readonly worktreePath: string;
  readonly branch: GitRefNameValue;
  readonly baseRef: GitRefNameValue;
  readonly startedFromOrigin: boolean;
  readonly setupScript: WorktreeMcpSetupScriptStatus;
  readonly continuation: WorktreeMcpContinuationStatus;
  readonly setupBlockedByAccessMode: boolean;
  readonly leftOutDetail: string | undefined;
}

export class ThreadWorktreePromotionService extends Context.Service<
  ThreadWorktreePromotionService,
  {
    readonly promote: (
      input: PromoteThreadToWorktreeInput,
    ) => Effect.Effect<PromoteThreadToWorktreeOutcome, ThreadWorktreePromotionError>;
  }
>()("t3/project/ThreadWorktreePromotionService") {}

const isTaskFolderError = Schema.is(TaskFolderError);
const isGitCommandError = Schema.is(GitCommandError);
const isDispatchError = Schema.is(OrchestratorDispatchError);

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function userFacingOperationReason(prefix: string, error: unknown): string {
  if (isTaskFolderError(error)) return error.detail;
  if (isGitCommandError(error)) return error.detail;
  if (isDispatchError(error)) {
    return userFacingDispatchErrorMessage(error.cause) ?? `${prefix}.`;
  }
  return `${prefix}.`;
}

function failure(
  code: ThreadWorktreePromotionErrorCode,
  reason: string,
  cause?: unknown,
): ThreadWorktreePromotionError {
  return cause === undefined
    ? new ThreadWorktreePromotionError({ code, reason })
    : new ThreadWorktreePromotionError({ code, reason, cause });
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const setupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;

  // Serialize promotions and MCP handoffs per thread to avoid creating and orphaning two worktrees.
  const threadsInFlight = new Set<string>();

  const asOperationFailed = (caller: ThreadWorktreePromotionCaller, prefix: string) =>
    Effect.mapError((error: unknown) =>
      failure(
        "operation_failed",
        caller.kind === "agent"
          ? `${prefix}: ${rawErrorMessage(error)}`
          : userFacingOperationReason(prefix, error),
        error,
      ),
    );

  const mapThreadLoadError =
    (threadId: ThreadId, caller: ThreadWorktreePromotionCaller) => (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      error._tag === "OrchestratorProjectionError"
        ? failure("thread_not_found", `Thread '${threadId}' was not found.`, error)
        : failure(
            "operation_failed",
            caller.kind === "agent"
              ? `Unable to read thread ${threadId}: ${rawErrorMessage(error)}`
              : "Could not read the thread.",
            error,
          );

  const loadAgentThread = (threadId: ThreadId, caller: ThreadWorktreePromotionCaller) =>
    threadManagement.getThreadRecords(threadId, []).pipe(
      Effect.mapError(mapThreadLoadError(threadId, caller)),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${threadId}' was not found.`),
      ),
    );

  const loadUserThread = (threadId: ThreadId) =>
    threadManagement
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      })
      .pipe(
        Effect.mapError(mapThreadLoadError(threadId, { kind: "user" })),
        Effect.filterOrFail(
          (projection) => projection.thread.deletedAt === null,
          () => failure("thread_not_found", `Thread '${threadId}' was not found.`),
        ),
      );

  const loadProject = (
    threadId: ThreadId,
    projectId: ProjectId,
    caller: ThreadWorktreePromotionCaller,
  ) =>
    projects.getById(projectId).pipe(
      asOperationFailed(
        caller,
        caller.kind === "agent" ? `Unable to read project ${projectId}` : "Could not read project",
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (
    projectId: ProjectId,
    caller: ThreadWorktreePromotionCaller,
  ) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed(caller, "Unable to read server settings"),
    );

  const allocateCommandIds = (caller: ThreadWorktreePromotionCaller) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => {
        if (caller.kind === "agent") {
          const part = (kind: string, operation: string) =>
            [kind, "mcp", encodeURIComponent(caller.providerSessionId), operation, uuid].join(":");
          return {
            commandId: CommandId.make(part("command", "worktree-handoff")),
            continuationMessageId: MessageId.make(part("message", "worktree-continuation")),
          };
        }
        return {
          commandId: CommandId.make(`command:user:worktree-promotion:${uuid}`),
          continuationMessageId: MessageId.make(`message:user:worktree-continuation:${uuid}`),
        };
      }),
      Effect.orDie,
    );

  // Untraced: called inside performPromote's span to pick a non-colliding temporary branch name.
  const pickAutoBranch = Effect.fnUntraced(function* (localBranchNames: ReadonlyArray<string>) {
    const existing = new Set(localBranchNames);
    // Git rejects refs/heads/t3/<token> when a refs/heads/t3 branch already exists.
    const flatten = existing.has("t3");
    for (let attempt = 0; attempt < 16; attempt++) {
      const uuid = yield* random.uuidV4().pipe(Effect.orDie);
      const generated = buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""));
      const candidate = flatten ? flattenTemporaryWorktreeBranchName(generated) : generated;
      if (!existing.has(candidate)) {
        return GitRefName.make(candidate);
      }
    }
    return yield* failure(
      "operation_failed",
      "Unable to allocate a unique branch name for the new worktree.",
    );
  });

  const requireUserIdle = Effect.fnUntraced(function* (
    projection: Effect.Success<ReturnType<typeof loadUserThread>>,
  ) {
    if (
      projection.thread.lineage.relationshipToParent === "subagent" ||
      projection.thread.handoff?.state === "pending" ||
      projection.thread.handoff?.state === "departing" ||
      projection.thread.handoff?.state === "departed"
    ) {
      return yield* failure("invalid_request", "This thread cannot move to a worktree.");
    }
    const blocker = yield* threadManagement
      .getWorkspaceMoveBlocker(projection)
      .pipe(asOperationFailed({ kind: "user" }, "Could not read the thread's activity"));
    if (blocker !== null) {
      return yield* failure(
        "invalid_request",
        blocker === "unfinished-work"
          ? "Finish or stop the thread's current work before moving it to a worktree."
          : "This thread is still saving a checkpoint. Try again after it finishes.",
      );
    }
  });

  const performPromote = Effect.fn("ThreadWorktreePromotionService.performPromote")(function* (
    input: PromoteThreadToWorktreeInput,
  ) {
    const { threadId, caller } = input;
    const alreadyInWorktree = (worktreePath: string) =>
      failure(
        "already_in_worktree",
        caller.kind === "agent"
          ? `Thread '${threadId}' is already attached to worktree '${worktreePath}'.`
          : "This thread is already attached to a worktree.",
      );

    const userProjection = caller.kind === "user" ? yield* loadUserThread(threadId) : null;
    const projection =
      userProjection !== null ? userProjection : yield* loadAgentThread(threadId, caller);
    if (projection.thread.worktreePath !== null) {
      return yield* alreadyInWorktree(projection.thread.worktreePath);
    }
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        caller.kind === "agent"
          ? `Thread '${threadId}' is archived and cannot be handed off to a worktree.`
          : "Archived threads cannot be moved to a worktree.",
      );
    }
    if (userProjection !== null) {
      yield* requireUserIdle(userProjection);
    }

    const project = yield* loadProject(threadId, projection.thread.projectId, caller);
    if (caller.kind === "user" && project.archivedAt != null) {
      return yield* failure("invalid_request", "Archived projects cannot create new worktrees.");
    }
    const projectCwd = project.workspaceRoot;

    // For agents, re-check the thread's modes when each piece is about to run since the fetch
    // in between can take a while. User-initiated promotions always run approved project commands.
    const projectCommandsNow: Effect.Effect<TaskFolders.ProjectCommands> =
      caller.kind === "user"
        ? Effect.succeed("permitted" as const)
        : loadAgentThread(threadId, caller).pipe(
            Effect.map(({ thread }) =>
              TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
            ),
            // A thread that cannot be read might be below Full access.
            Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
          );

    // A project that tracks repositories moves into a task folder: its own folder, which need
    // not be a repository, and a worktree of each tracked one.
    const taskPlan = yield* taskFolders
      .plan({ projectId: project.id })
      .pipe(asOperationFailed(caller, "Unable to read the project's repositories"));
    yield* TaskFolders.requireSomeRepository(taskPlan).pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail, error)),
    );
    const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
    const localStatus = yield* gitWorkflow
      .localStatus({ cwd: projectCwd })
      .pipe(asOperationFailed(caller, "Unable to read git status"));
    if (projectIsRepository && !localStatus.isRepo) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    const localBranchNames = projectIsRepository
      ? yield* gitWorkflow
          .listLocalBranchNames(projectCwd)
          .pipe(asOperationFailed(caller, "Unable to list branches"))
      : [];
    let requestedBranch: GitRefNameValue;
    if (input.branch !== undefined) {
      if (localBranchNames.includes(input.branch)) {
        const existingRef = yield* gitWorkflow
          .listRefs({ cwd: projectCwd, query: input.branch, refKind: "local" })
          .pipe(
            Effect.map((result) =>
              result.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true),
            ),
            Effect.orElseSucceed(() => undefined),
          );
        const checkoutPath = existingRef?.worktreePath ?? null;
        return yield* failure(
          "invalid_request",
          `Branch '${input.branch}' already exists${
            checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
          }. Choose a different branch name, or delete the existing branch${
            checkoutPath === null ? "" : " and its worktree"
          } first.`,
        );
      }
      requestedBranch = input.branch;
    } else {
      requestedBranch = yield* pickAutoBranch(localBranchNames);
    }

    let baseRef = input.baseRef;
    if (baseRef === undefined && !projectIsRepository) {
      // Each repository starts from its own default branch.
      baseRef = GitRefName.make("HEAD");
    } else if (baseRef === undefined) {
      if (localStatus.refName === null) {
        return yield* failure(
          "invalid_request",
          caller.kind === "agent"
            ? "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly."
            : "Could not determine the current branch of the project workspace (detached HEAD?). Check out a branch first.",
        );
      }
      baseRef = GitRefName.make(localStatus.refName);
    }

    const startFromOrigin =
      input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(project.id, caller));

    let worktreeBaseRef: string = baseRef;
    let baseRefName: string = baseRef;
    let startedFromOrigin = false;
    // Set when a repository the project only contains could not get its worktree.
    let leftOutDetail: string | undefined;
    if (startFromOrigin && projectIsRepository) {
      const resolvedRemoteBase = yield* gitWorkflow
        .fetchWorktreeBaseCommit({ cwd: projectCwd, refName: baseRef })
        .pipe(asOperationFailed(caller, `Unable to fetch the remote base of '${baseRef}'`));
      if (resolvedRemoteBase !== null) {
        worktreeBaseRef = resolvedRemoteBase.commitSha;
        baseRefName = `refs/remotes/${resolvedRemoteBase.remoteRefName}`;
        startedFromOrigin = true;
      }
    }

    const ids = yield* allocateCommandIds(caller);

    // Mask interruption after worktree creation through setup; binding can detach and interrupt the caller.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const worktree = yield* restore(
          Effect.suspend(
            (): Effect.Effect<
              {
                readonly path: string;
                readonly refName: string;
                readonly taskFolder: string | null;
              },
              GitCommandError | TaskFolderError
            > =>
              taskPlan === null
                ? gitWorkflow
                    .createWorktree({
                      cwd: projectCwd,
                      refName: worktreeBaseRef,
                      newRefName: requestedBranch,
                      baseRefName,
                      path: null,
                    })
                    .pipe(Effect.map((created) => ({ ...created.worktree, taskFolder: null })))
                : taskFolders
                    .create({
                      plan: taskPlan,
                      branch: requestedBranch,
                      projectStart: { refName: worktreeBaseRef, baseRefName },
                      baseBranch: input.baseRef,
                      startFromOrigin,
                      projectCommands: projectCommandsNow,
                    })
                    .pipe(
                      Effect.map((created) => {
                        // A layout command is handed the branch name, not the fetched commit.
                        startedFromOrigin =
                          !created.laidOutByProject &&
                          (startedFromOrigin || created.repositoriesStartedFromOrigin);
                        leftOutDetail = TaskFolders.leftOutRepositoriesDetail(
                          created.skippedRepositories,
                        );
                        return {
                          path: created.taskFolder.projectPath,
                          refName: created.branch,
                          taskFolder: created.taskFolder.root,
                        };
                      }),
                    ),
          ).pipe(asOperationFailed(caller, "Unable to create the worktree")),
        );
        const worktreePath = worktree.path;
        const worktreeBranch = GitRefName.make(worktree.refName);

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            const detail = rawErrorMessage(Cause.squash(cause));
            return Effect.logWarning(logMessage, {
              threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        const createdTaskFolder = worktree.taskFolder;
        const removeCreatedWorktree = Effect.suspend(
          (): Effect.Effect<unknown, GitCommandError | TaskFolderError> =>
            createdTaskFolder === null
              ? gitWorkflow
                  .removeWorktree({ cwd: projectCwd, path: worktreePath, force: true })
                  .pipe(
                    Effect.andThen(
                      Effect.suspend(() =>
                        gitWorkflow.deleteLocalBranch({
                          cwd: projectCwd,
                          refName: worktree.refName,
                          force: true,
                        }),
                      ),
                    ),
                  )
              : taskFolders.remove({
                  root: createdTaskFolder,
                  force: true,
                  forget: true,
                  projectCommands: projectCommandsNow,
                  deleteBranch: worktree.refName,
                }),
        ).pipe(Effect.ignoreCause({ log: true }));

        const recheckAndBind = Effect.gen(function* () {
          // A concurrent binding or new run may have landed during git work; do not orphan a second worktree.
          const userRecheck = caller.kind === "user" ? yield* loadUserThread(threadId) : null;
          const recheck =
            userRecheck !== null ? userRecheck : yield* loadAgentThread(threadId, caller);
          if (recheck.thread.worktreePath !== null) {
            return yield* alreadyInWorktree(recheck.thread.worktreePath);
          }
          if (recheck.thread.archivedAt !== null) {
            return yield* failure(
              "invalid_request",
              caller.kind === "agent"
                ? `Thread '${threadId}' was archived while the worktree was being created; the handoff was rolled back.`
                : "Thread was archived while the worktree was being created; the move was rolled back.",
            );
          }
          if (userRecheck !== null) {
            yield* requireUserIdle(userRecheck);
          }
          return yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: ids.commandId,
              threadId,
              branch: worktreeBranch,
              worktreePath,
              expectedWorktreePath: null,
              ...(caller.kind === "user" ? { expectedIdle: true } : {}),
              // Binding detaches the session and ends the caller; a later send could lose the race.
              ...(input.continuationPrompt === undefined
                ? {}
                : {
                    continuation: {
                      messageId: ids.continuationMessageId,
                      text: input.continuationPrompt,
                    },
                  }),
            })
            .pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) {
                  return Effect.failCause(cause as Cause.Cause<never>);
                }
                const squashed = Cause.squash(cause);
                return Effect.fail(
                  failure(
                    "operation_failed",
                    caller.kind === "agent"
                      ? `Unable to re-point the thread at the worktree: ${rawErrorMessage(squashed)}`
                      : userFacingOperationReason(
                          "Unable to re-point the thread at the worktree",
                          squashed,
                        ),
                    squashed,
                  ),
                );
              }),
            );
        }).pipe(
          // Do not remove on interruption alone; the thread binding may already have committed.
          Effect.onError((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : removeCreatedWorktree,
          ),
        );

        const bound = yield* recheckAndBind;
        const continuation: WorktreeMcpContinuationStatus =
          input.continuationPrompt === undefined
            ? { status: "skipped" }
            : {
                status: "scheduled",
                delivery: bound.storedEvents.some(
                  ({ event }) => event.type === "run.created" && event.payload.status !== "queued",
                )
                  ? "started"
                  : "queued",
              };

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);

        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        const setupPermission = input.runSetupScript === false ? null : yield* projectCommandsNow;
        if (setupPermission === "permitted") {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId,
              projectId: projection.thread.projectId,
              projectCwd,
              worktreePath,
              canWriteCommand: projectCommandsNow.pipe(
                Effect.map((policy) => policy === "permitted"),
              ),
              project: {
                id: project.id,
                workspaceRoot: project.workspaceRoot,
                scripts: project.scripts,
              },
            })
            .pipe(
              Effect.map((result): WorktreeMcpSetupScriptStatus =>
                result.status === "started"
                  ? {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    }
                  : result.status === "skipped-for-link"
                    ? { status: "skipped" }
                    : { status: "no-script" },
              ),
              reportFailed("worktree promotion setup script failed"),
            );
        }

        const outcome: PromoteThreadToWorktreeOutcome = {
          worktreePath,
          branch: worktreeBranch,
          baseRef,
          startedFromOrigin,
          setupScript,
          continuation,
          setupBlockedByAccessMode: setupPermission === "agent-below-full-access",
          leftOutDetail,
        };
        return outcome;
      }),
    );
  });

  const promote: ThreadWorktreePromotionService["Service"]["promote"] = Effect.fn(
    "ThreadWorktreePromotionService.promote",
  )(function* (input) {
    // Acquire and register cleanup atomically so cancellation cannot strand the guard until restart.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (threadsInFlight.has(input.threadId)) {
          return Effect.fail(
            failure(
              "promotion_in_progress",
              input.caller.kind === "agent"
                ? `A worktree handoff is already in progress for thread '${input.threadId}'.`
                : "This thread is already moving to a new worktree.",
            ),
          );
        }
        threadsInFlight.add(input.threadId);
        return restore(performPromote(input)).pipe(
          Effect.ensuring(Effect.sync(() => threadsInFlight.delete(input.threadId))),
        );
      }),
    );
  });

  return ThreadWorktreePromotionService.of({ promote });
});

export const layer: Layer.Layer<
  ThreadWorktreePromotionService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
> = Layer.effect(ThreadWorktreePromotionService, make);
