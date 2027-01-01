import {
  CommandId,
  GitRefName,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import type {
  WorktreeMcpContinuationStatus,
  WorktreeMcpSetupScriptStatus,
} from "@t3tools/contracts/worktreeMcp";
import {
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
} from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { dispatchFailure, unavailable } from "../mcp/threadAccess.ts";
import {
  OrchestratorDispatchError,
  UNFINISHED_WORK_RECORD_FILTER,
} from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDatabaseErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "./WorktreeSetupTracker.ts";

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
  | {
      readonly kind: "agent";
      readonly providerSessionId: string;
      /** The run to continue in the worktree, since binding it ends that run's turn. */
      readonly resumeRunId: RunId | null;
    };

interface PromoteThreadToWorktreeInput {
  readonly threadId: ThreadId;
  readonly caller: ThreadWorktreePromotionCaller;
  readonly branch?: GitRefNameValue | undefined;
  readonly baseRef?: GitRefNameValue | undefined;
  readonly startFromOrigin?: boolean | undefined;
  readonly runSetupScript?: boolean | undefined;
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

const isPromotionError = Schema.is(ThreadWorktreePromotionError);
const isTaskFolderError = Schema.is(TaskFolderError);
const isGitCommandError = Schema.is(GitCommandError);
const isDispatchError = Schema.is(OrchestratorDispatchError);

function gitFailureReasonMessage(reason: GitCommandError["reason"]): string | undefined {
  switch (reason) {
    case "branch_already_exists":
      return "The branch already exists. Choose a different branch name.";
    case "branch_checked_out_in_worktree":
      return "That branch is already checked out in another worktree. Choose a different branch name.";
    case "ref_name_conflict":
      return "That branch name conflicts with an existing Git ref. Choose a different branch name.";
    case "ref_not_found":
      return "The requested base ref was not found.";
    case "path_already_exists":
      return "The target worktree path already exists.";
    case "not_a_repository":
      return "The project workspace is not a git repository.";
    case "authentication_failed":
      return "Git authentication failed while preparing the worktree.";
    case "host_key_unverified":
      return "Git could not verify the remote host key.";
    case "remote_unreachable":
      return "Could not reach the Git remote.";
    case "config_locked":
      return "Git's configuration is locked. Try again once the other Git operation finishes.";
    default:
      return undefined;
  }
}

function operationFailureReason(prefix: string, error: unknown): string {
  if (isGitCommandError(error)) {
    return gitFailureReasonMessage(error.reason) ?? `${prefix}.`;
  }
  if (isTaskFolderError(error)) {
    const gitReason = isGitCommandError(error.cause)
      ? gitFailureReasonMessage(error.cause.reason)
      : undefined;
    // The detail names the repository that failed.
    return gitReason === undefined
      ? error.detail
      : `${error.detail.replace(/\.$/, "")}. ${gitReason}`;
  }
  if (Predicate.isTagged(error, "OrchestratorThreadMovedError")) {
    return "This thread was moved to another machine.";
  }
  if (isDispatchError(error)) {
    const dbMessage = userFacingDatabaseErrorMessage(error.cause);
    if (dbMessage !== undefined) return dbMessage;
    if (typeof error.cause === "string" && error.cause.trim().length > 0) {
      return error.cause.trim();
    }
    if (Predicate.isTagged(error.cause, "OrchestratorThreadMovedError")) {
      return "This thread was moved to another machine.";
    }
    return `${prefix}.`;
  }
  return `${prefix}.`;
}

function setupFailureReason(error: unknown): string {
  if (Predicate.isTagged(error, "ProjectSetupScriptUnsupportedShellError")) {
    return "Setup script completion is not supported in this shell.";
  }
  if (Predicate.isTagged(error, "ProjectSetupScriptProjectNotFoundError")) {
    return "Could not find the project for the setup script.";
  }
  if (Predicate.isTagged(error, "ProjectSetupScriptOperationError")) {
    return (error as ProjectSetupScriptRunner.ProjectSetupScriptOperationError).operation ===
      "openTerminal"
      ? "Could not open the setup script terminal."
      : "Could not start the setup script.";
  }
  return "Could not start the setup script.";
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
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;

  // Serialize promotions and MCP handoffs per thread to avoid creating and orphaning two worktrees.
  const threadsInFlight = new Set<string>();

  const asOperationFailed = (prefix: string) =>
    Effect.mapError((error: unknown) =>
      failure("operation_failed", operationFailureReason(prefix, error), error),
    );

  const mapThreadLoadError =
    (threadId: ThreadId, caller: ThreadWorktreePromotionCaller) => (error: unknown) =>
      Predicate.isTagged(error, "OrchestratorProjectionError")
        ? failure("thread_not_found", `Thread '${threadId}' was not found.`, error)
        : failure(
            "operation_failed",
            operationFailureReason(
              caller.kind === "agent"
                ? `Unable to read thread ${threadId}`
                : "Could not read the thread",
              error,
            ),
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
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], UNFINISHED_WORK_RECORD_FILTER)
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

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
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
    options?: { readonly ignoreWorkspaceHold?: boolean },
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
      .getWorkspaceMoveBlocker(projection, options)
      .pipe(asOperationFailed("Could not read the thread's activity"));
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
    // in between can take a while. User promotions still respect a fenced linkOrigin.
    const projectCommandsNow: Effect.Effect<TaskFolders.ProjectCommands> =
      caller.kind === "user"
        ? Effect.succeed(TaskFolders.projectCommandsForLink(projection.thread.linkOrigin))
        : loadAgentThread(threadId, caller).pipe(
            Effect.map(({ thread }) =>
              TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
            ),
            // A thread that cannot be read might be below Full access.
            Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
          );
    // The repository's hooks are its own code: below Full access, Git starts none of them.
    const withRepositoryHooksNow = Effect.provideServiceEffect(
      GitVcsDriver.RepositoryHooks,
      projectCommandsNow.pipe(
        Effect.map((policy): GitVcsDriver.RepositoryHooksPolicy =>
          policy === "permitted" ? { _tag: "all" } : { _tag: "none" },
        ),
      ),
    );

    // A project that tracks repositories moves into a task folder: its own folder, which need
    // not be a repository, and a worktree of each tracked one. Nobody picks repositories here.
    const taskPlan = yield* taskFolders
      .plan({ projectId: project.id, uncapped: true })
      .pipe(asOperationFailed("Unable to read the project's repositories"));
    yield* TaskFolders.requireSomeRepository(taskPlan).pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail, error)),
    );
    const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
    // Not the full status, which scans the whole checkout.
    if (
      projectIsRepository &&
      (yield* gitWorkflow
        .repositoryRoot(projectCwd)
        .pipe(asOperationFailed("Unable to read the project's repository"))) === null
    ) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    const localBranchNames = projectIsRepository
      ? yield* gitWorkflow
          .listLocalBranchNames(projectCwd)
          .pipe(asOperationFailed("Unable to list branches"))
      : [];
    let requestedBranch: GitRefNameValue;
    if (input.branch !== undefined) {
      const blocking = yield* gitWorkflow.findBlockingBranch({
        cwd: projectCwd,
        branch: input.branch,
        localBranchNames,
        // A task folder picks a free name when only the case differs.
        exactCase: taskPlan !== null,
      });
      if (blocking?.relation === "same") {
        const existingRef = yield* gitWorkflow
          .listRefs({ cwd: projectCwd, query: blocking.name, refKind: "local" })
          .pipe(
            Effect.map((result) =>
              result.refs.find((ref) => ref.name === blocking.name && ref.isRemote !== true),
            ),
            Effect.orElseSucceed(() => undefined),
          );
        const checkoutPath = existingRef?.worktreePath ?? null;
        return yield* failure(
          "invalid_request",
          `Branch '${blocking.name}' already exists${
            checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
          }. Choose a different branch name, or delete the existing branch${
            checkoutPath === null ? "" : " and its worktree"
          } first.`,
        );
      }
      // Task folders can flatten temporary names or let the project's layout choose the checkout.
      if (
        blocking !== undefined &&
        (taskPlan === null || (!taskPlan.laysOutFolder && !isTemporaryWorktreeBranch(input.branch)))
      ) {
        return yield* failure(
          "invalid_request",
          `Branch '${input.branch}' conflicts with existing branch '${blocking.name}'. Choose a different branch name.`,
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
      const currentBranch = yield* gitWorkflow
        .currentBranch(projectCwd)
        .pipe(asOperationFailed("Unable to read the current branch"));
      if (currentBranch === null) {
        return yield* failure(
          "invalid_request",
          caller.kind === "agent"
            ? "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly."
            : "Could not determine the current branch of the project workspace (detached HEAD?). Check out a branch first.",
        );
      }
      baseRef = GitRefName.make(currentBranch);
    } else if (!projectIsRepository && taskPlan !== null && !taskPlan.laysOutFolder) {
      const wanted = baseRef.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, "");
      if (wanted !== "" && wanted !== "HEAD") {
        const missingRepos: Array<string> = [];
        for (const repository of taskPlan.repositories) {
          const hasLocal = yield* gitWorkflow
            .hasCommit({ cwd: repository.path, refName: `refs/heads/${wanted}` })
            .pipe(asOperationFailed("Unable to inspect repository refs"));
          const hasRemote =
            hasLocal ||
            (yield* gitWorkflow
              .hasCommit({ cwd: repository.path, refName: `refs/remotes/origin/${wanted}` })
              .pipe(asOperationFailed("Unable to inspect repository refs")));
          if (!hasRemote) {
            missingRepos.push(repository.name);
          }
        }
        if (missingRepos.length > 0) {
          return yield* failure(
            "invalid_request",
            `Base ref '${baseRef}' was not found in ${missingRepos.join(", ")}. Omit baseRef to use each repository's default branch.`,
          );
        }
      }
    }

    const startFromOrigin =
      input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(project.id));

    let worktreeBaseRef: string = baseRef;
    let baseRefName: string = baseRef;
    let startedFromOrigin = false;
    // Set when a repository the project only contains could not get its worktree.
    let leftOutDetail: string | undefined;
    let preparedCheckout: GitVcsDriver.CreateWorktreeOptions["preparedCheckout"];
    if (startFromOrigin && projectIsRepository) {
      if (taskPlan === null) {
        preparedCheckout = yield* gitWorkflow
          .prepareWorktreeCheckout(projectCwd, baseRef)
          .pipe(withRepositoryHooksNow);
      }
      const resolvedRemoteBase = yield* gitWorkflow
        .fetchWorktreeBaseCommit({ cwd: projectCwd, refName: baseRef })
        .pipe(
          withRepositoryHooksNow,
          asOperationFailed(`Unable to fetch the remote base of '${baseRef}'`),
        );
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
                    .createWorktree(
                      {
                        cwd: projectCwd,
                        refName: worktreeBaseRef,
                        newRefName: requestedBranch,
                        baseRefName,
                        path: null,
                      },
                      { preparedCheckout },
                    )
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
          ).pipe(withRepositoryHooksNow, asOperationFailed("Unable to create the worktree")),
        );
        const worktreePath = worktree.path;
        const worktreeBranch = GitRefName.make(worktree.refName);

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause as Cause.Cause<never>);
            }
            const detail = setupFailureReason(Cause.squash(cause));
            return Effect.logWarning(logMessage, {
              threadId,
              worktreePath,
              reason: detail,
              cause,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        const createdTaskFolder = worktree.taskFolder;
        const removeCreatedWorktree = Effect.suspend(
          (): Effect.Effect<boolean, GitCommandError | TaskFolderError> =>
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
                    Effect.as(true),
                  )
              : taskFolders
                  .remove({
                    root: createdTaskFolder,
                    force: true,
                    forget: true,
                    projectCommands: projectCommandsNow,
                    deleteBranch: worktree.refName,
                  })
                  .pipe(Effect.map(({ kept }) => kept.length === 0)),
        ).pipe(
          withRepositoryHooksNow,
          Effect.catchCause((cause) =>
            Effect.logWarning("worktree promotion rollback cleanup failed", {
              threadId,
              worktreePath,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );

        // A new hold clears a failed launch's guard; a promotion that does not bind restores it.
        const launchFailure = yield* worktreeSetupTracker.workspaceFailure(threadId);
        // Hold the workspace through binding and any blocking setup script for user promotions.
        const releaseWorkspace =
          caller.kind === "user"
            ? yield* worktreeSetupTracker.holdWorkspace(threadId)
            : Effect.void;

        return yield* Effect.gen(function* () {
          let archivedDuringCreate = false;
          const recheckAndBind = Effect.gen(function* () {
            // A concurrent binding or new run may have landed during git work; do not orphan a second worktree.
            const userRecheck = caller.kind === "user" ? yield* loadUserThread(threadId) : null;
            const recheck =
              userRecheck !== null ? userRecheck : yield* loadAgentThread(threadId, caller);
            if (recheck.thread.worktreePath !== null) {
              return yield* alreadyInWorktree(recheck.thread.worktreePath);
            }
            if (recheck.thread.archivedAt !== null) {
              archivedDuringCreate = true;
              return yield* failure(
                "invalid_request",
                caller.kind === "agent"
                  ? `Thread '${threadId}' was archived while the worktree was being created.`
                  : "Thread was archived while the worktree was being created.",
              );
            }
            const projectNow = yield* loadProject(threadId, recheck.thread.projectId, caller);
            if (projectNow.workspaceRoot !== projectCwd) {
              return yield* failure(
                "invalid_request",
                "The project folder changed while the worktree was being created.",
              );
            }
            if (userRecheck !== null) {
              yield* requireUserIdle(userRecheck, { ignoreWorkspaceHold: true });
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
                ...(caller.kind === "user" || caller.resumeRunId === null
                  ? {}
                  : {
                      continuation: {
                        messageId: ids.continuationMessageId,
                        resumeRunId: caller.resumeRunId,
                      },
                    }),
              })
              .pipe(
                Effect.catchCause((cause) => {
                  if (Cause.hasInterruptsOnly(cause)) {
                    return Effect.failCause(cause as Cause.Cause<never>);
                  }
                  const squashed = Cause.squash(cause);
                  const prefix = "Unable to re-point the thread at the worktree";
                  const error = Cause.findErrorOption(cause);
                  const reason =
                    caller.kind === "user"
                      ? operationFailureReason(prefix, squashed)
                      : `${prefix}: ${(Option.isSome(error) ? dispatchFailure(error.value) : unavailable()).message}`;
                  return Effect.fail(failure("operation_failed", reason, squashed));
                }),
              );
          }).pipe(
            Effect.catchCause((cause) => {
              // Do not remove on interruption alone; the thread binding may already have committed.
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause as Cause.Cause<never>);
              }
              return removeCreatedWorktree.pipe(
                Effect.flatMap((cleanedUp) => {
                  if (archivedDuringCreate) {
                    return Effect.fail(
                      failure(
                        "invalid_request",
                        cleanedUp
                          ? caller.kind === "agent"
                            ? `Thread '${threadId}' was archived while the worktree was being created; the new worktree was removed.`
                            : "Thread was archived while the worktree was being created; the new worktree was removed."
                          : caller.kind === "agent"
                            ? `Thread '${threadId}' was archived while the worktree was being created, and the new worktree at '${worktreePath}' could not be removed automatically.`
                            : "Thread was archived while the worktree was being created, and the new worktree could not be removed automatically.",
                      ),
                    );
                  }
                  if (!cleanedUp) {
                    const squashed = Cause.squash(cause);
                    if (isPromotionError(squashed)) {
                      return Effect.fail(
                        failure(
                          squashed.code,
                          `${squashed.reason} The new worktree could not be removed automatically.`,
                          squashed.cause,
                        ),
                      );
                    }
                  }
                  return Effect.failCause(cause);
                }),
              );
            }),
          );

          const bound = yield* recheckAndBind;
          const continuationRun = bound.storedEvents.find(
            ({ event }) =>
              event.type === "run.created" &&
              event.payload.userMessageId === ids.continuationMessageId,
          )?.event;
          const continuation: WorktreeMcpContinuationStatus =
            continuationRun?.type === "run.created"
              ? {
                  status: "scheduled",
                  delivery: continuationRun.payload.status === "queued" ? "queued" : "started",
                }
              : { status: "skipped" };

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
                ...(caller.kind === "user" ? { observeCompletion: {} } : {}),
                project: {
                  id: project.id,
                  workspaceRoot: project.workspaceRoot,
                  scripts: project.scripts,
                },
              })
              .pipe(
                Effect.flatMap(
                  Effect.fnUntraced(
                    function* (result): Effect.fn.Return<WorktreeMcpSetupScriptStatus> {
                      if (result.status === "skipped-for-link") return { status: "skipped" };
                      if (result.status !== "started") return { status: "no-script" };
                      if (caller.kind === "user" && result.completion !== undefined) {
                        if (result.async) {
                          yield* result.completion.pipe(
                            Effect.ignoreCause({ log: true }),
                            Effect.forkDetach,
                          );
                        } else {
                          const completion = yield* restore(result.completion);
                          if (completion.skipped) return { status: "skipped" };
                          if (completion.exitCode !== 0) {
                            const detail =
                              completion.exitCode === null
                                ? "Setup script stopped before completing."
                                : `Setup script exited with code ${completion.exitCode}.`;
                            yield* Effect.logWarning("worktree promotion setup script failed", {
                              threadId,
                              worktreePath,
                              exitCode: completion.exitCode,
                              reason: detail,
                            });
                            return { status: "failed", detail };
                          }
                        }
                      }
                      return {
                        status: "started",
                        scriptName: result.scriptName,
                        terminalId: result.terminalId,
                      };
                    },
                  ),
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
        }).pipe(
          Effect.onError(() =>
            launchFailure === null
              ? Effect.void
              : worktreeSetupTracker.failWorkspace(threadId, launchFailure),
          ),
          Effect.ensuring(releaseWorkspace),
        );
      }),
    );
  }, Effect.scoped);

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
  | WorktreeSetupTracker.WorktreeSetupTracker
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
> = Layer.effect(ThreadWorktreePromotionService, make);
