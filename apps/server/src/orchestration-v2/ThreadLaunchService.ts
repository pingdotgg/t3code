import * as WorkspaceProvisioner from "../workspace/WorkspaceProvisioner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveVirtualModel } from "@t3tools/shared/virtualModels";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  GitCommandError,
  WORKTREE_SETUP_STAGE_ORDER,
  type ChatAttachment,
  type MessageId,
  type ModelSelection,
  type SettingsModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2WorkflowOrigin,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadProjection,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  type ThreadGroup,
  type ThreadToolOverrides,
  ProjectId,
  type RunId,
  type RuntimeMode,
  type ScheduledTaskId,
  TaskFolderError,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  branchNameFromTitle,
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  formatGeneratedBranchName,
  isTemporaryWorktreeBranch,
} from "@t3tools/shared/git";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { parseGitCloneProgressLine } from "../project/gitCloneProgress.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { isChildWorktree } from "../git/worktreeBranchPolicy.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  makeRestoreMissingWorktree,
  type WorktreeThread,
} from "../workspace/restoreMissingWorktree.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
const BRANCH_NAME_TIMEOUT = "20 seconds";

export type ThreadLaunchWorkspaceStrategy =
  | { readonly type: "root"; readonly branch?: string | undefined }
  | {
      readonly type: "existing_worktree";
      readonly worktreePath: string;
      readonly branch?: string | undefined;
    }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: string | undefined;
      readonly startFromOrigin?: boolean | undefined;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
      readonly discoveredOptional?: boolean | undefined;
    };

export interface ThreadLaunchInitialMessage {
  readonly messageId?: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: import("@t3tools/contracts").OrchestrationMessageContext | undefined;
  /** Ask the first run for a result as data matching this JSON Schema. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
}

export interface ThreadLaunchInput {
  readonly commandId: CommandId;
  readonly threadId?: ThreadId;
  readonly reuseExistingThread?: boolean;
  readonly projectCheckStartedAt?: string;
  readonly forkFrom?: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly workspaceThreadId?: ThreadId | undefined;
    readonly carryChanges?: boolean | undefined;
  };
  readonly projectId: ProjectId;
  readonly title: string;
  readonly generateTitle?: boolean;
  /** The caller chose `title`, so a first message keeps it. */
  readonly titleRenamed?: boolean;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly toolOverrides?: ThreadToolOverrides;
  /** The group a new thread starts in. */
  readonly group?: ThreadGroup;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
  /** A thread whose agents may not write the workspace, such as an issue-creation side chat. */
  readonly readOnlyWorkspace?: boolean | undefined;
  readonly initialMessage?: ThreadLaunchInitialMessage;
  readonly importedNativeThread?: {
    readonly ref: {
      readonly driver: ProviderDriverKind;
      readonly nativeId: string;
      readonly strength: "strong";
    };
    readonly metadata?: OrchestrationV2ProviderThreadNativeMetadata;
  };
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  /** The linked environment this launch is for, if one asked for it. */
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  /** The parent there, when that environment's agent delegated this as a task. */
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
  /** The workflow run this thread is an agent step of. */
  readonly workflowRun?: OrchestrationV2WorkflowOrigin;
}

type PreparationInput = Pick<
  ThreadLaunchInput,
  | "commandId"
  | "projectId"
  | "workspaceStrategy"
  | "initialMessage"
  | "forkFrom"
  | "linkOrigin"
  | "projectCheckStartedAt"
> & {
  readonly reusedWorktree?: { readonly baseRef: string };
  /** Set when an agent asked for this run, with the thread it asked from if it has one. */
  readonly askedByAgent?: { readonly threadId: ThreadId | undefined };
};

export interface ThreadLaunchPreparationInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

export interface ThreadLaunchResult {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection;
  /** The launch's last write (the initial message, else the thread claim) was accepted before this call. */
  readonly resumed: boolean;
  readonly sequence?: number;
}

export class ThreadLaunchError extends Schema.TaggedError<
  ThreadLaunchError,
  { readonly brand: unique symbol }
>()("ThreadLaunchError", {
  operation: Schema.Literals([
    "resolve-project",
    "read-receipt",
    "generate-metadata",
    "provision-worktree",
    "run-setup-script",
    "create-thread",
    "update-thread",
    "dispatch-message",
    "release-run",
    "fail-run",
  ]),
  commandId: CommandId,
  projectId: ProjectId,
  threadId: Schema.optional(ThreadId),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Thread launch ${this.commandId} failed during ${this.operation}.`;
  }
}

export class ThreadLaunchBaseRefError extends Schema.TaggedError<ThreadLaunchBaseRefError>()(
  "ThreadLaunchBaseRefError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    baseRef: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Base ref "${this.baseRef}" does not resolve to a commit in project "${this.projectTitle}" (${this.workspaceRoot}).`;
  }
}

export class ThreadLaunchBaseRefRequiredError extends Schema.TaggedError<ThreadLaunchBaseRefRequiredError>()(
  "ThreadLaunchBaseRefRequiredError",
  {},
) {
  override get message(): string {
    return "Select a base branch before sending in New worktree mode.";
  }
}

export class ThreadLaunchBranchExistsError extends Schema.TaggedError<
  ThreadLaunchBranchExistsError,
  { readonly brand: unique symbol }
>()("ThreadLaunchBranchExistsError", {
  projectId: ProjectId,
  projectTitle: Schema.String,
  branch: Schema.String,
}) {
  override get message(): string {
    return `Branch "${this.branch}" already exists in project "${this.projectTitle}".`;
  }
}

export class ThreadLaunchBranchConflictError extends Schema.TaggedError<
  ThreadLaunchBranchConflictError,
  { readonly brand: unique symbol }
>()("ThreadLaunchBranchConflictError", {
  projectId: ProjectId,
  projectTitle: Schema.String,
  branch: Schema.String,
  conflictingBranch: Schema.String,
}) {
  override get message(): string {
    return `Branch "${this.branch}" cannot be created in project "${this.projectTitle}": branch "${this.conflictingBranch}" exists.`;
  }
}

export class ThreadLaunchNotRepositoryError extends Schema.TaggedError<
  ThreadLaunchNotRepositoryError,
  { readonly brand: unique symbol }
>()("ThreadLaunchNotRepositoryError", {
  projectId: ProjectId,
  projectTitle: Schema.String,
  workspaceRoot: Schema.String,
}) {
  override get message(): string {
    return `Project "${this.projectTitle}" (${this.workspaceRoot}) is not a Git repository.`;
  }
}

export class ThreadLaunchRepositoryUnusableError extends Schema.TaggedError<ThreadLaunchRepositoryUnusableError>()(
  "ThreadLaunchRepositoryUnusableError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Git cannot use the repository of project "${this.projectTitle}" (${this.workspaceRoot}), so it cannot get a worktree. Check the repository's Git configuration, such as a core.worktree that points outside the project folder.`;
  }
}

export class ThreadLaunchService extends Context.Service<
  ThreadLaunchService,
  {
    readonly launch: (
      input: ThreadLaunchInput,
    ) => Effect.Effect<
      ThreadLaunchResult,
      ThreadLaunchError | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    /** Check a new worktree's base ref and branch name before creation for early errors; launch otherwise accepts and reports these failures inside the thread. */
    readonly checkWorktreeBase: (
      input: Pick<ThreadLaunchInput, "projectId" | "workspaceStrategy" | "forkFrom"> & {
        /** Skips the check when this launch was already accepted, so its retry replays. */
        readonly commandId?: CommandId;
      },
    ) => Effect.Effect<
      void,
      | ThreadLaunchBaseRefError
      | ThreadLaunchBranchExistsError
      | ThreadLaunchBranchConflictError
      | ThreadLaunchNotRepositoryError
      | ThreadLaunchRepositoryUnusableError
      | TaskFolderError
    >;
    /** True only when the project's folder is known not to be a Git repository. */
    readonly isNonGitProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    /**
     * The repositories a worktree child gets in a project with several: those of the task folder
     * at `parentWorktreePath`, else the default choice. Fails when that leaves none of them.
     */
    readonly childWorktreeRepositories: (input: {
      readonly projectId: ProjectId;
      readonly parentWorktreePath: string | null;
    }) => Effect.Effect<ReadonlyArray<{ readonly path: string }> | undefined, TaskFolderError>;
    /**
     * A person's worktree request runs in the folder when the project is a plain folder with no
     * repository to check out; agents keep the not-a-repository error from `checkWorktreeBase`.
     */
    readonly resolveClientWorkspaceStrategy: (
      input: Pick<OrchestrationV2ThreadLaunchInput, "projectId" | "workspaceStrategy"> &
        Partial<
          Pick<OrchestrationV2ThreadLaunchInput, "commandId" | "reuseExistingThread" | "threadId">
        >,
    ) => Effect.Effect<ThreadLaunchWorkspaceStrategy, ThreadLaunchBaseRefRequiredError>;
    readonly retryPreparation: (
      input: ThreadLaunchPreparationInput,
    ) => Effect.Effect<
      Orchestrator.OrchestratorV2DispatchResult,
      | Orchestrator.OrchestratorV2Error
      | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    readonly prepareRun: (input: ThreadLaunchPreparationInput) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadLaunchService") {}

const isThreadLaunchError = Schema.is(ThreadLaunchError);
const isWorkspacePreparationError = Schema.is(WorkspaceProvisioner.WorkspacePreparationError);
const isGitCommandError = Schema.is(GitCommandError);

export function failureDetail(error: unknown): string {
  if (isThreadLaunchError(error)) {
    const cause = error.cause;
    const gitError = isWorkspacePreparationError(cause) ? cause.cause : cause;
    if (
      isGitCommandError(gitError) &&
      (gitError.operation === "GitVcsDriver.fetchRemote" ||
        gitError.operation === "GitVcsDriver.fetchWorktreeBaseCommit")
    )
      return gitError.detail;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `Workspace preparation failed during ${error.operation.replaceAll("-", " ")}: ${detail}`;
  }
  return `Workspace preparation failed: ${error instanceof Error ? error.message : String(error)}`;
}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const workspaceProvisioner = yield* Effect.serviceOption(
    WorkspaceProvisioner.WorkspaceProvisioner,
  );
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const cloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const terminals = yield* TerminalManager.TerminalManager;
  const git = yield* GitWorkflow.GitWorkflowService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const restoreMissingWorktree = yield* makeRestoreMissingWorktree;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  // A project-folder launch that names no branch records the folder's checkout, as the composer does.
  const launchBranch = (strategy: ThreadLaunchWorkspaceStrategy, workspaceRoot: string) =>
    strategy.type === "root" && strategy.branch === undefined
      ? git.currentBranch(workspaceRoot).pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(strategy.branch ?? null);
  const preparationScope = yield* Scope.make("sequential");
  const scheduledLaunches = yield* Ref.make<ReadonlySet<CommandId>>(new Set());
  yield* Effect.addFinalizer(() => Scope.close(preparationScope, Exit.void));

  const mapError =
    (input: PreparationInput, operation: ThreadLaunchError["operation"], threadId?: ThreadId) =>
    (cause: unknown) =>
      new ThreadLaunchError({
        operation,
        commandId: input.commandId,
        projectId: input.projectId,
        ...(threadId === undefined ? {} : { threadId }),
        cause,
      });

  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  /**
   * Whether the project's own code may run for this preparation. An agent has it run only from a
   * thread in Full access: the thread it asked from, or the one being prepared when it named
   * none, whose modes whoever asked could not set above their own. Asked again before each piece
   * of the project's code, since fetching and checking out in between can take minutes.
   */
  const projectCommandsFor = Effect.fn("ThreadLaunchService.projectCommandsFor")(function* (
    input: PreparationInput,
    threadId: ThreadId,
  ) {
    if (input.askedByAgent === undefined)
      return TaskFolders.projectCommandsForLink(input.linkOrigin);
    const live = (id: ThreadId) =>
      threads.getThreadShell(id).pipe(
        Effect.map((shell) => (shell === null || shell.deletedAt !== null ? null : shell)),
        Effect.orElseSucceed(() => null),
      );
    const asker = yield* live(input.askedByAgent.threadId ?? threadId);
    // A thread that cannot be read might be below Full access, the one that asked included.
    return TaskFolders.projectCommandsForAgent(
      input.linkOrigin,
      asker ?? { runtimeMode: "approval-required", interactionMode: "default" },
      maxRuntimeMode,
    );
  });

  // Who sent a run's message asked for the run; preparing it again asks for the same run.
  const askedByAgent = (
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "createdBy">,
    message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
  ): Pick<PreparationInput, "askedByAgent"> =>
    (message?.createdBy ?? thread.createdBy) === "agent"
      ? { askedByAgent: { threadId: message?.senderThreadId } }
      : {};

  const recordBranchRenameFailure = Effect.fn("ThreadLaunchService.recordBranchRenameFailure")(
    function* (threadId: ThreadId, runId: RunId, branch: string, cause: Cause.Cause<unknown>) {
      const error = Cause.squash(cause);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "branch-rename" }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position, after the run's existing items.
              ordinal: 0,
              status: "completed",
              title: "Branch not renamed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: `Could not rename the worktree branch, so it stays ${branch}. ${error instanceof Error ? error.message : String(error)}`,
            },
          },
        ],
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the branch rename failure", { cause }),
    ),
  );

  const readReceipt = (input: ThreadLaunchInput, commandId: CommandId) =>
    receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError(mapError(input, "read-receipt", input.threadId)));

  const initialMessageCommandId = (commandId: CommandId) =>
    CommandId.make(`${commandId}:initial-message`);

  const validateReusableThread = Effect.fn("ThreadLaunchService.validateReusableThread")(function* (
    input: ThreadLaunchInput,
    threadId: ThreadId,
  ) {
    const projection = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
    if (
      projection.thread.projectId !== input.projectId ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      (yield* threads
        .getMessageCount(threadId)
        .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))) > 0 ||
      projection.runs.length > 0
    ) {
      return yield* mapError(
        input,
        "update-thread",
        threadId,
      )("Only an empty active thread in the target project can change workspace during launch.");
    }
  });

  const checkWorktreeBase: ThreadLaunchService["Service"]["checkWorktreeBase"] = Effect.fn(
    "ThreadLaunchService.checkWorktreeBase",
  )(function* (input) {
    const strategy = input.workspaceStrategy;
    if (strategy.type !== "worktree") return;
    if (input.forkFrom?.carryChanges === true) return;
    const commandId = input.commandId;
    const [isScratch, receipt, projectOption] = yield* Effect.all(
      [
        managedFolders.isScratchProject(input.projectId),
        commandId === undefined
          ? Effect.succeedNone
          : receipts.getByCommandId(commandId).pipe(Effect.orElseSucceed(() => Option.none())),
        projects.getById(input.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
      ],
      { concurrency: "unbounded" },
    );
    // launch() turns a Scratch worktree request into a root launch.
    if (isScratch) return;
    if (Option.isSome(receipt) && receipt.value.status === "accepted") return;
    const project = Option.getOrUndefined(projectOption);
    if (project === undefined || project.workspaceConfig !== undefined) return;
    const cwd = project.workspaceRoot;
    const taskPlan = yield* taskFolders.plan({
      projectId: project.id,
      repositories: strategy.repositories,
    });
    // Each repository of a plain project folder starts from its own default branch.
    if (taskPlan !== null && !taskPlan.projectIsRepository) return;
    const { baseRef, branch } = strategy;
    // Errors keep their order below: missing repository, then base ref, then branch exists or conflicts.
    const [repositoryRoot, hasBaseCommit, localBranches] = yield* Effect.all(
      [
        git.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => undefined)),
        // `:/text` is a commit search, which cannot be asked for a commit type.
        baseRef.startsWith(":")
          ? Effect.succeed(true)
          : // `git worktree add` reads `-` as the previous checkout.
            git
              .hasCommit({ cwd, refName: baseRef === "-" ? "@{-1}" : baseRef })
              .pipe(Effect.orElseSucceed(() => true)),
        branch !== undefined
          ? git
              .listLocalBranchNames(cwd)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          : Effect.succeed<ReadonlyArray<string>>([]),
      ],
      { concurrency: "unbounded" },
    );
    if (repositoryRoot === null) {
      // The registry reports a repository Git cannot read as none; ask Git whether it is one.
      const unusable = yield* checkpointStore.isGitRepository(cwd).pipe(Effect.flip, Effect.option);
      const attributes = { projectId: project.id, projectTitle: project.title, workspaceRoot: cwd };
      return yield* Option.isSome(unusable)
        ? new ThreadLaunchRepositoryUnusableError({ ...attributes, cause: unusable.value })
        : new ThreadLaunchNotRepositoryError(attributes);
    }
    const projectSettings = resolveProjectSettings(
      yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS)),
      input.projectId,
    ).settings;
    const resolvesIn = Effect.fnUntraced(function* (repository: string) {
      if (strategy.startFromOrigin ?? projectSettings.newWorktreesStartFromOrigin) {
        const remote = yield* git.resolveWorktreeBaseRemote({ cwd: repository, refName: baseRef });
        // The remote may have deleted the branch; ask it rather than trusting the name.
        if (
          remote !== null &&
          (yield* git.fetchWorktreeBaseCommit({ cwd: repository, refName: baseRef, remote })) !==
            null
        )
          return true;
      }
      // git worktree add accepts remote-tracking branches; let Git decide when any matching ref exists.
      if (yield* git.hasRefNamed({ cwd: repository, refName: baseRef })) return true;
      return !(yield* git.hasCommit({ cwd: repository, refName: "HEAD" }));
    });
    let baseResolves =
      hasBaseCommit || (yield* resolvesIn(cwd).pipe(Effect.orElseSucceed(() => true)));
    // A selected repository with the base starts there; the project folder falls back to its default branch.
    for (const repository of taskPlan?.repositories ?? []) {
      if (baseResolves) break;
      baseResolves = yield* git
        .hasCommit({ cwd: repository.path, refName: baseRef === "-" ? "@{-1}" : baseRef })
        .pipe(
          Effect.flatMap((hasCommit) =>
            hasCommit ? Effect.succeed(true) : resolvesIn(repository.path),
          ),
          Effect.orElseSucceed(() => true),
        );
    }
    if (!baseResolves)
      return yield* new ThreadLaunchBaseRefError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: project.workspaceRoot,
        baseRef,
      });
    if (branch === undefined) return;
    if (localBranches.includes(branch))
      return yield* new ThreadLaunchBranchExistsError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
      });
    // Provisioning flattens temporary names that collide, so only explicit names are refused.
    if (isTemporaryWorktreeBranch(branch)) return;
    const conflictingBranch = localBranches.find(
      (existing) => existing.startsWith(`${branch}/`) || branch.startsWith(`${existing}/`),
    );
    if (conflictingBranch !== undefined)
      return yield* new ThreadLaunchBranchConflictError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
        conflictingBranch,
      });
  });

  const isNonGitProject: ThreadLaunchService["Service"]["isNonGitProject"] = Effect.fn(
    "ThreadLaunchService.isNonGitProject",
  )(function* (projectId) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return false;
    // Unlike `git.repositoryRoot`, this fails on a repository Git cannot read, which is not "no repository".
    return yield* checkpointStore.isGitRepository(project.value.workspaceRoot).pipe(
      Effect.map((isRepository) => !isRepository),
      Effect.orElseSucceed(() => false),
    );
  });

  /**
   * A recorded worktree strategy can outlive the ref it names: tasks saved before
   * the base followed the repo's default branch kept `"main"`, and a base branch
   * can be deleted after it was recorded. Re-base on the remote's default branch,
   * then on the checked-out commit, instead of failing every launch.
   */
  const worktreeFallbackBase = Effect.fn("ThreadLaunchService.worktreeFallbackBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (remoteName !== null) {
      const defaultBranch = yield* git.resolveDefaultBranchName(cwd, remoteName);
      if (defaultBranch !== null) {
        // Fetch freshens the default branch the way the recorded base would have been.
        const remoteBase = yield* git
          .fetchWorktreeBaseCommit({
            cwd,
            refName: defaultBranch,
            remote: { remoteName, branchName: defaultBranch },
          })
          .pipe(
            Effect.map((base) => ({ fetchFailed: false as const, base })),
            Effect.catchTags({
              GitCommandError: (error) =>
                Effect.succeed({ fetchFailed: error.reason !== "ref_not_found", base: null }),
            }),
          );
        if (remoteBase.base !== null) {
          return {
            startRef: remoteBase.base.commitSha,
            baseRefName: `refs/remotes/${remoteBase.base.remoteRefName}`,
          };
        }
        // A missing remote branch invalidates its tracking ref even when fetch failed.
        if (remoteBase.fetchFailed) {
          const trackingRef = `refs/remotes/${remoteName}/${defaultBranch}`;
          if (yield* git.hasCommit({ cwd, refName: trackingRef })) {
            return { startRef: trackingRef, baseRefName: trackingRef };
          }
        }
      }
    }
    const currentBranch = yield* git.currentBranch(cwd);
    if (currentBranch !== null) {
      return { startRef: currentBranch, baseRefName: currentBranch };
    }
    return (yield* git.hasCommit({ cwd, refName: "HEAD" }))
      ? { startRef: "HEAD", baseRefName: "HEAD" }
      : null;
  });

  const worktreeIsShared = Effect.fn("ThreadLaunchService.worktreeIsShared")(function* (
    root: string,
    owner: ThreadId,
  ) {
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
    const checkoutRoot = yield* realPath(root);
    const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    for (const binding of bindings) {
      if (binding.threadId === owner) continue;
      if (isWithinRoot(path, yield* realPath(binding.worktreePath), checkoutRoot)) return true;
    }
    return false;
  });

  const prepareInBackground = Effect.fn("ThreadLaunchService.prepareInBackground")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
    releaseWorkspace: Effect.Effect<void>,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError(mapError(input, "resolve-project", threadId)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(mapError(input, "resolve-project", threadId)("Project no longer exists.")),
          onSome: Effect.succeed,
        }),
      ),
    );

    const workspaceThread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
    const childWorktree =
      input.workspaceStrategy.type === "worktree" &&
      (yield* isChildWorktree(workspaceThread, projections.findThread).pipe(
        Effect.mapError(mapError(input, "update-thread", threadId)),
      ));
    const carryChanges =
      input.workspaceStrategy.type === "worktree" &&
      input.forkFrom?.carryChanges === true &&
      workspaceThread?.lineage.parentThreadId != null;
    const carrySourceThread = carryChanges
      ? yield* threads
          .getThreadShell(workspaceThread.lineage.parentThreadId!)
          .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))
      : null;
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS)),
      input.projectId,
    ).settings;
    const initialMessage = input.initialMessage;
    const generateBranchNameFor = Effect.fn("ThreadLaunchService.generateBranchNameFor")(function* (
      cwd: string,
      message: ThreadLaunchInitialMessage,
    ) {
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        input.projectId,
      ).settings;
      // The agent waits for this name, so a title that somebody chose for the work gives it
      // without a model. One that only repeats the start of the prompt was not chosen.
      if (settings.branchNamingMode === "static") {
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        const name =
          (thread.titleRenamed === true || thread.lineage.relationshipToParent === "subagent") &&
          !message.text.trimStart().startsWith(thread.title.replace(/\.{3}$/, ""))
            ? branchNameFromTitle(thread.title)
            : null;
        if (name !== null) {
          return {
            branch: formatGeneratedBranchName(name, {
              mode: "static",
              prefix: settings.branchNamePrefix,
              instructions: "",
            }),
            exactName: false,
          };
        }
      }
      const modelSelection =
        settings.sourceControlWriterModelSelection === null
          ? settings.textGenerationModelSelection
          : ServerSettings.selectSourceControlWriterModelSelection(
              settings,
              yield* providerRegistry.getProviders,
              input.projectId,
            );
      const current = yield* threads.getThreadShell(threadId);
      const sessionModelSelection = current
        ? {
            instanceId: current.modelSelection.instanceId,
            model: current.modelSelection.model,
          }
        : undefined;
      const namingInput = {
        naming: {
          mode: settings.branchNamingMode,
          prefix: settings.branchNamePrefix,
          instructions: settings.branchNameInstructions,
        },
        cwd,
        message: message.text,
        attachments: message.attachments,
        ...(message.context ? { context: message.context } : {}),
        projectId: input.projectId,
      };
      return yield* textGeneration
        .generateBranchName({
          ...namingInput,
          modelSelection,
          ...(sessionModelSelection ? { sessionModelSelection } : {}),
          responseTimeout: BRANCH_NAME_TIMEOUT,
        })
        .pipe(
          Effect.map((result) => ({
            branch: result.branch,
            exactName: settings.branchNamingMode === "custom",
          })),
        );
    });

    const renameBranchForThreads = Effect.fn("ThreadLaunchService.renameBranchForThreads")(
      function* (
        cwd: string,
        oldBranch: string,
        worktreePath: string | null,
        name: { readonly branch: string; readonly exactName: boolean },
        onRenamed?: (branch: string) => void,
        taskFolderRoot?: string,
      ) {
        const current = yield* threads.getThreadShell(threadId);
        if (
          !current ||
          current.deletedAt !== null ||
          (taskFolderRoot === undefined && (yield* git.currentBranch(cwd)) !== oldBranch)
        )
          return null;
        const renamed = yield* Effect.gen(function* () {
          if (taskFolderRoot === undefined)
            return yield* git.renameBranch({
              cwd,
              oldBranch,
              newBranch: name.branch,
              exactName: name.exactName,
            });
          return yield* taskFolders.renameBranch({
            root: taskFolderRoot,
            oldBranch,
            newBranch: name.branch,
            exactName: name.exactName,
          });
        }).pipe(
          Effect.tap((renamed) => Effect.sync(() => onRenamed?.(renamed.branch))),
          Effect.uninterruptible,
        );
        const owner = yield* threads.getThreadShell(threadId);
        if (owner?.worktreePath === worktreePath && owner.branch === oldBranch) {
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${input.commandId}:branch-rename`),
            threadId,
            branch: renamed.branch,
            expectedBranch: oldBranch,
            expectedWorktreePath: worktreePath,
          });
        }
        const visited = new Set([threadId]);
        // Reread after each pass so descendants that inherit their parent's branch are included.
        while (true) {
          const snapshot = yield* threads.getShellSnapshot(
            worktreePath === null ? { projectId: input.projectId } : { worktreePath },
          );
          const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
            (thread) =>
              !visited.has(thread.id) &&
              (worktreePath !== null || thread.projectId === input.projectId) &&
              thread.worktreePath === worktreePath &&
              thread.branch === oldBranch,
          );
          if (sharing.length === 0) break;
          for (const thread of sharing) {
            visited.add(thread.id);
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`${input.commandId}:branch-rename:${thread.id}`),
              threadId: thread.id,
              branch: renamed.branch,
              expectedBranch: oldBranch,
              expectedWorktreePath: worktreePath,
            });
          }
        }
        yield* git.invalidateLocalStatus(cwd);
        return renamed.branch;
      },
    );

    if (workspaceThread?.workspaceConfiguration !== undefined) {
      let workspaceReleased = false;
      const releaseRunAndWorkspace = Effect.gen(function* () {
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.release",
              commandId: CommandId.make(`${input.commandId}:release`),
              threadId,
              runId,
            })
            .pipe(Effect.mapError(mapError(input, "release-run", threadId)));
        }
        workspaceReleased = true;
        yield* releaseWorkspace;
      }).pipe(Effect.uninterruptible);
      if (workspaceThread.workspace === undefined) {
        if (Option.isNone(workspaceProvisioner))
          return yield* mapError(
            input,
            "provision-worktree",
            threadId,
          )("Workspace provisioner is unavailable.");
        yield* setupTracker.begin({
          threadId,
          branch: input.workspaceStrategy.branch ?? null,
          baseRef:
            input.workspaceStrategy.type === "worktree" ? input.workspaceStrategy.baseRef : "HEAD",
          stages: WORKTREE_SETUP_STAGE_ORDER,
          ...(input.projectCheckStartedAt && {
            projectCheckStartedAt: input.projectCheckStartedAt,
          }),
          fiber: yield* Effect.fiber,
        });
        const requestedBranch = input.workspaceStrategy.branch;
        const shouldNameBranch =
          input.workspaceStrategy.type === "worktree" &&
          (requestedBranch === undefined || isTemporaryWorktreeBranch(requestedBranch)) &&
          initialMessage !== undefined;
        yield* setupTracker.stageStatus(
          threadId,
          "naming",
          shouldNameBranch ? "running" : "skipped",
        );
        // Start branch naming alongside worktree provisioning so LLM latency overlaps checkout.
        const branchName =
          shouldNameBranch && initialMessage !== undefined
            ? yield* generateBranchNameFor(project.workspaceRoot, initialMessage).pipe(
                Effect.forkChild,
              )
            : null;
        // Stop interrupted naming from being marked failed when an unrelated launch stage fails.
        const skipRunningNaming = Effect.gen(function* () {
          const currentNaming = (yield* setupTracker.get(threadId))?.stages.find(
            (stage) => stage.id === "naming",
          );
          if (currentNaming?.status === "running") {
            yield* setupTracker.stageStatus(threadId, "naming", "skipped");
          }
        });
        const prepared = yield* workspaceProvisioner.value
          .prepare({
            threadId,
            projectId: input.projectId,
            config: workspaceThread.workspaceConfiguration,
            scripts: project.scripts,
            strategy: input.workspaceStrategy,
            ...(childWorktree ? { childWorktree: true } : {}),
            ...(carryChanges ? { carryChanges: true } : {}),
            ...(carrySourceThread?.workspace === undefined
              ? {}
              : { carrySourceWorkspace: carrySourceThread.workspace }),
            ...(carrySourceThread === null
              ? {}
              : { carrySourceWorktreePath: carrySourceThread.worktreePath }),
          })
          .pipe(
            Effect.mapError(mapError(input, "provision-worktree", threadId)),
            Effect.onError((cause) =>
              Effect.gen(function* () {
                if (branchName !== null) yield* Fiber.interrupt(branchName);
                yield* skipRunningNaming;
                yield* setupTracker.finish(
                  threadId,
                  Cause.hasInterruptsOnly(cause) ? "cancelled" : "failed",
                  Cause.hasInterruptsOnly(cause) ? null : failureDetail(Cause.squash(cause)),
                );
              }),
            ),
          );
        let naming: Fiber.Fiber<unknown> | null = null;
        yield* Effect.gen(function* () {
          yield* threads
            .dispatch({
              type: "thread.workspace.bind",
              commandId: CommandId.make(`${input.commandId}:workspace-group`),
              threadId,
              expectedWorkspaceRevisionId: null,
              ...(runId === null ? {} : { preparingRunId: runId }),
              workspace: prepared.workspace,
            })
            .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
          if (branchName !== null) {
            naming = yield* Fiber.join(branchName).pipe(
              Effect.matchEffect({
                onFailure: (cause) =>
                  setupTracker.stageStatus(threadId, "naming", "failed", failureDetail(cause)),
                onSuccess: (name) =>
                  // Finish all repo renames and metadata updates once renaming starts so launch
                  // failure never leaves a workspace group half-renamed or out of sync with git.
                  Effect.forEach(
                    prepared.workspace.resources,
                    (resource) => {
                      const binding = prepared.workspace.bindings.find(
                        (item) => item.resourceId === resource.id,
                      )!;
                      return binding.launchBranch === null
                        ? Effect.void
                        : renameBranchForThreads(
                            resource.checkoutRoot,
                            binding.launchBranch,
                            resource.checkoutRoot,
                            name,
                          ).pipe(
                            Effect.tap((branch) =>
                              branch !== null &&
                              prepared.workspace.bindings.some(
                                (item) =>
                                  item.resourceId === resource.id &&
                                  item.rootId === prepared.workspace.primaryRootId,
                              )
                                ? setupTracker.update(threadId, (snapshot) => ({
                                    ...snapshot,
                                    branch,
                                  }))
                                : Effect.void,
                            ),
                            Effect.asVoid,
                          );
                    },
                    { discard: true },
                  ).pipe(
                    Effect.matchEffect({
                      onFailure: (cause) =>
                        setupTracker.stageStatus(
                          threadId,
                          "naming",
                          "failed",
                          failureDetail(cause),
                        ),
                      onSuccess: () => setupTracker.stageStatus(threadId, "naming", "done"),
                    }),
                    Effect.uninterruptible,
                  ),
              }),
              Effect.forkChild,
            );
          }
          yield* setupTracker.markUncancellable(threadId);
          yield* setupTracker.stageStatus(threadId, "agent", "running");
          yield* releaseRunAndWorkspace;
          yield* setupTracker.stageStatus(threadId, "agent", "done");
          yield* Effect.all(
            [
              naming === null ? Effect.void : Fiber.join(naming),
              prepared.completion.pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Workspace setup failed after launch", { threadId, cause }),
                ),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          );
          yield* setupTracker.finish(threadId, "done");
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if (naming !== null) yield* Fiber.interrupt(naming);
              if (branchName !== null) yield* Fiber.interrupt(branchName);
              if (!workspaceReleased) yield* prepared.cancel;
            }),
          ),
          Effect.onError((cause) =>
            Effect.gen(function* () {
              if (naming !== null) yield* Fiber.interrupt(naming);
              if (branchName !== null) yield* Fiber.interrupt(branchName);
              yield* skipRunningNaming;
              if (!(workspaceReleased && Cause.hasInterruptsOnly(cause))) {
                yield* setupTracker.finish(
                  threadId,
                  Cause.hasInterruptsOnly(cause) ? "cancelled" : "failed",
                  Cause.hasInterruptsOnly(cause) ? null : failureDetail(Cause.squash(cause)),
                );
              }
            }),
          ),
        );
        return;
      }
      yield* releaseRunAndWorkspace;
      yield* setupTracker.stageStatus(threadId, "agent", "done");
      yield* setupTracker.finish(threadId, "done");
      return;
    }

    const reused = input.reusedWorktree;
    const tracked = input.workspaceStrategy.type === "worktree" || reused !== undefined;
    let createdWorktreePath: string | null = null;
    let createdBranch: string | null = null;
    let createdTaskFolder: string | null = null;
    let setupTerminalId: string | null = null;
    let workspaceRecorded = false;
    let workspaceReleased = false;
    // Stop background renames before forgetting worktrees; completed renames record them again.
    let branchRename: Fiber.Fiber<unknown> | null = null;
    let stopBranchName: Effect.Effect<void> = Effect.void;
    if (input.workspaceStrategy.type === "worktree") {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: input.workspaceStrategy.baseRef,
        stages: WORKTREE_SETUP_STAGE_ORDER,
        ...(input.projectCheckStartedAt && { projectCheckStartedAt: input.projectCheckStartedAt }),
        fiber: yield* Effect.fiber,
      });
    } else if (reused !== undefined) {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: reused.baseRef,
        stages: ["setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
    }
    const projectCommandsNow = projectCommandsFor(input, threadId);
    yield* Effect.gen(function* () {
      const requestedBranch = input.workspaceStrategy.branch;
      const generatedTemporaryBranch =
        input.workspaceStrategy.type === "worktree" && requestedBranch === undefined;
      let branch: string | null;
      if (generatedTemporaryBranch) {
        const uuid = yield* randomUuidV4;
        branch = buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""));
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.map((settings) => resolveProjectSettings(settings, input.projectId).settings),
          Effect.orElseSucceed(() => null),
        );
        if (settings?.branchNamingMode === "static" || settings?.branchNamingMode === "custom") {
          branch = formatGeneratedBranchName(branch.slice(-8), {
            mode: settings.branchNamingMode,
            prefix: settings.branchNamePrefix,
            instructions: "",
          });
        }
      } else {
        branch = yield* launchBranch(input.workspaceStrategy, project.workspaceRoot);
      }
      let worktreePath =
        input.workspaceStrategy.type === "existing_worktree"
          ? input.workspaceStrategy.worktreePath
          : null;
      if (
        input.workspaceStrategy.type === "existing_worktree" &&
        workspaceThread?.workspaceConfiguration === undefined
      ) {
        const existingWorktreePath = input.workspaceStrategy.worktreePath;
        const hasWorktreeMetadata = yield* fileSystem
          .exists(path.join(existingWorktreePath, ".git"))
          .pipe(Effect.orElseSucceed(() => true));
        if (!hasWorktreeMetadata) {
          // Storage cleanup removes idle worktrees but keeps their branch and path so a later
          // turn can recreate them. Rebuild before setup scripts see a missing folder.
          const restoreThread: WorktreeThread = {
            id: threadId,
            projectId: input.projectId,
            worktreePath: existingWorktreePath,
            branch,
            ...(workspaceThread?.lineage === undefined ? {} : { lineage: workspaceThread.lineage }),
            ...(workspaceThread?.linkOrigin === undefined
              ? {}
              : { linkOrigin: workspaceThread.linkOrigin }),
          };
          const restored = yield* withWorkspaceLease(
            path.resolve(existingWorktreePath),
            restoreMissingWorktree(restoreThread),
          ).pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          if (restored === undefined && (yield* isManagedWorktreePath(existingWorktreePath))) {
            return yield* mapError(
              input,
              "provision-worktree",
              threadId,
            )(
              `The worktree at ${existingWorktreePath} was removed and branch "${branch ?? "(unknown)"}" could not be rebuilt from any permitted base branch.`,
            );
          }
        }
      }
      let createdTaskBranch = false;
      if (input.workspaceStrategy.type === "root") {
        const uuid = yield* randomUuidV4;
        const prepared = yield* git
          .prepareTaskBranch({
            cwd: project.workspaceRoot,
            branch: buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", "")),
            startFromOrigin: settings.newWorktreesStartFromOrigin,
          })
          .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
        branch = prepared.branch;
        createdTaskBranch = prepared.created;
      }
      // The agent waits for this LLM call; start it now so it overlaps fetch, checkout and setup.
      const branchName =
        reused === undefined &&
        initialMessage !== undefined &&
        (input.workspaceStrategy.type === "worktree" ||
          worktreePath !== null ||
          createdTaskBranch) &&
        branch !== null &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
          ? yield* generateBranchNameFor(
              worktreePath ?? project.workspaceRoot,
              initialMessage,
            ).pipe(Effect.forkIn(preparationScope))
          : null;
      if (branchName !== null) stopBranchName = Fiber.interrupt(branchName);
      if (input.workspaceStrategy.type === "worktree") {
        const taskPlan = yield* taskFolders
          .plan({
            projectId: project.id,
            repositories: input.workspaceStrategy.repositories,
            // Nobody is there to choose repositories for a scheduled run.
            uncapped: input.initialMessage?.scheduledTaskId !== undefined,
            discoveredOptional: input.workspaceStrategy.discoveredOptional,
          })
          .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
        // A plain project folder has no branch of its own to fetch or start from.
        const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.progress",
              commandId: CommandId.make(`${input.commandId}:progress:worktree`),
              threadId,
              runId,
              phase: "worktree",
            })
            .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        }
        const carrySourceCwd = carryChanges
          ? (carrySourceThread?.worktreePath ??
            carrySourceThread?.projectWorkspaceRoot ??
            project.workspaceRoot)
          : null;
        const requestedBaseRef = input.workspaceStrategy.baseRef;
        let startRef = requestedBaseRef;
        let baseRefName = requestedBaseRef;
        if (carrySourceCwd !== null && projectIsRepository) {
          const headCommit = yield* git
            .resolveCommit({ cwd: carrySourceCwd, revision: "HEAD" })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          const sourceBranch = yield* git
            .currentBranch(carrySourceCwd)
            .pipe(Effect.orElseSucceed(() => null));
          startRef = headCommit.commitSha;
          baseRefName = sourceBranch ?? requestedBaseRef;
        }
        const remote =
          carrySourceCwd === null &&
          projectIsRepository &&
          (input.workspaceStrategy.startFromOrigin ?? settings.newWorktreesStartFromOrigin)
            ? yield* git
                .resolveWorktreeBaseRemote({
                  cwd: project.workspaceRoot,
                  refName: input.workspaceStrategy.baseRef,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            : null;
        const shouldFetch = remote !== null;
        yield* setupTracker.stageStatus(threadId, "fetch", shouldFetch ? "running" : "skipped");
        let fetchedBase = false;
        if (remote !== null) {
          const remoteBase = yield* git
            .fetchWorktreeBaseCommit({
              cwd: project.workspaceRoot,
              refName: input.workspaceStrategy.baseRef,
              remote,
              onProgress: (fetchProgress) =>
                setupTracker.stage(threadId, "fetch", { fetchProgress }),
            })
            .pipe(
              Effect.tapError((error) =>
                setupTracker.stageStatus(threadId, "fetch", "failed", error.detail),
              ),
              Effect.mapError(mapError(input, "provision-worktree", threadId)),
            );
          if (remoteBase !== null) {
            startRef = remoteBase.commitSha;
            baseRefName = `refs/remotes/${remoteBase.remoteRefName}`;
            fetchedBase = true;
          }
        }
        if (shouldFetch) yield* setupTracker.stageStatus(threadId, "fetch", "done");
        // `:/text` bases are commit searches, not refs; `hasCommit` treats the appended
        // `^{commit}` as part of the pattern (same guard as checkWorktreeBase).
        const recordedBaseResolves =
          !projectIsRepository ||
          fetchedBase ||
          startRef.startsWith(":") ||
          (yield* git
            .hasCommit({
              cwd: project.workspaceRoot,
              // `git worktree add` reads `-` as the previous checkout.
              refName: startRef === "-" ? "@{-1}" : startRef,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId))));
        if (!recordedBaseResolves) {
          const remoteName =
            remote?.remoteName ??
            (yield* git
              .resolvePrimaryRemoteName(project.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => null)));
          const fallback = yield* worktreeFallbackBase(project.workspaceRoot, remoteName).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (fallback !== null) {
            startRef = fallback.startRef;
            baseRefName = fallback.baseRefName;
            yield* setupTracker.update(threadId, (snapshot) => ({
              ...snapshot,
              baseRef: fallback.baseRefName,
            }));
          }
        }
        if (
          branch !== null &&
          projectIsRepository &&
          (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
        ) {
          const parts = branch.split("/");
          for (let depth = 1; depth < parts.length; depth++) {
            if (
              yield* git
                .hasCommit({
                  cwd: project.workspaceRoot,
                  refName: `refs/heads/${parts.slice(0, depth).join("/")}`,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            ) {
              branch = generatedTemporaryBranch
                ? branch.replaceAll("/", "-")
                : flattenTemporaryWorktreeBranchName(branch);
              break;
            }
          }
        }
        const shouldNameBranch =
          branch !== null && isTemporaryWorktreeBranch(branch) && initialMessage !== undefined;
        yield* setupTracker.stageStatus(
          threadId,
          "naming",
          shouldNameBranch ? "running" : "skipped",
        );
        yield* setupTracker.stageStatus(threadId, "checkout", "running");
        // Set when a repository the project only contains could not get its worktree.
        let leftOutDetail: string | undefined;
        let submoduleProgressReportedAt = Number.NEGATIVE_INFINITY;
        const progress: GitVcsDriver.CreateWorktreeProgress = {
          onWorktreeClaimed: (path) =>
            Effect.sync(() => {
              createdWorktreePath = path;
              // A task folder has already claimed the name its repositories share.
              createdBranch ??= branch;
            }),
          onCheckoutProgress: (progress) =>
            setupTracker.stage(threadId, "checkout", { percent: progress.percent }),
          onSubmodulesStarted: () =>
            setupTracker
              .stageStatus(threadId, "checkout", "done")
              .pipe(Effect.andThen(setupTracker.stageStatus(threadId, "submodules", "running"))),
          onSubmodulesDisabled: ({ source }) =>
            setupTracker.stageStatus(threadId, "submodules", "skipped", `disabled in ${source}`),
          onSubmoduleLine: (line) => {
            // Paths may contain quotes; git closes the path with "': ".
            const submodulePath = /^\s*Submodule path '(.+)': /.exec(line)?.[1];
            if (submodulePath !== undefined) {
              return setupTracker.stage(threadId, "submodules", { detail: submodulePath });
            }
            if (parseGitCloneProgressLine(line) === null) return Effect.void;
            // Git redraws on every percent; hold the websocket to one update a second.
            return Effect.flatMap(Clock.currentTimeMillis, (now) => {
              if (now - submoduleProgressReportedAt < 1000) return Effect.void;
              submoduleProgressReportedAt = now;
              return setupTracker.stage(threadId, "submodules", {
                detail: line.trim().replace(/\s+/g, " "),
              });
            });
          },
          onSubmodulesFinished: ({ ok, detail }) =>
            setupTracker.stageStatus(
              threadId,
              "submodules",
              ok ? "done" : "warning",
              ok ? undefined : (detail ?? "submodule checkout failed"),
            ),
        };
        const worktree =
          taskPlan === null
            ? (yield* git
                .createWorktree(
                  {
                    cwd: project.workspaceRoot,
                    refName: startRef,
                    newRefName: branch!,
                    baseRefName,
                    path: null,
                  },
                  {
                    projectId: input.projectId,
                    ...(carrySourceCwd === null ? {} : { carryChangesFromCwd: carrySourceCwd }),
                    ...(childWorktree ? { childWorktree: true } : {}),
                    progress,
                  },
                )
                .pipe(
                  Effect.catchIf(
                    (error) => error.reason === "ref_not_found",
                    (cause) =>
                      Effect.fail(
                        new ThreadLaunchBaseRefError({
                          projectId: project.id,
                          projectTitle: project.title,
                          workspaceRoot: project.workspaceRoot,
                          baseRef: requestedBaseRef,
                          cause,
                        }),
                      ),
                  ),
                  Effect.mapError(mapError(input, "provision-worktree", threadId)),
                )).worktree
            : yield* taskFolders
                .create({
                  plan: taskPlan,
                  branch: branch!,
                  ...(carrySourceCwd === null ? {} : { carryChangesFromCwd: carrySourceCwd }),
                  ...(childWorktree ? { childWorktree: true } : {}),
                  projectStart: { refName: startRef, baseRefName },
                  baseBranch: input.workspaceStrategy.baseRef,
                  startFromOrigin:
                    input.workspaceStrategy.startFromOrigin ?? settings.newWorktreesStartFromOrigin,
                  projectCommands: projectCommandsNow,
                  projectProgress: progress,
                  onClaimed: (taskFolder, claimedBranch) =>
                    Effect.sync(() => {
                      createdTaskFolder = taskFolder.root;
                      createdWorktreePath = taskFolder.projectPath;
                      createdBranch = claimedBranch;
                    }),
                  onRepository: ({ name, done, total }) =>
                    setupTracker.stage(threadId, "checkout", {
                      detail: `${name} (${done} of ${total})`,
                    }),
                })
                .pipe(
                  Effect.map((created) => {
                    leftOutDetail = TaskFolders.leftOutRepositoriesDetail(
                      created.skippedRepositories,
                    );
                    return {
                      path: created.taskFolder.projectPath,
                      refName: created.branch,
                    };
                  }),
                  Effect.mapError(mapError(input, "provision-worktree", threadId)),
                );
        worktreePath = worktree.path;
        branch = worktree.refName;
        createdWorktreePath = worktreePath;
        createdBranch = branch;
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          worktreePath,
          branch,
          stages: snapshot.stages.map((stage) =>
            stage.id === "submodules" && stage.status === "pending"
              ? { ...stage, status: "skipped", detail: "none" }
              : stage,
          ),
        }));
        yield* leftOutDetail === undefined
          ? setupTracker.stageStatus(threadId, "checkout", "done")
          : setupTracker.stageStatus(threadId, "checkout", "warning", leftOutDetail);
      }

      // Do not rewrite reused worktrees; that could undo the original branch rename.
      if (reused === undefined) {
        // An existing worktree launched without a branch records its checkout's. Kept out of
        // `branch` so a checkout on a temporary branch is not renamed below.
        const recordedBranch =
          branch ??
          (worktreePath === null
            ? null
            : yield* git.currentBranch(worktreePath).pipe(Effect.orElseSucceed(() => null)));
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${input.commandId}:workspace`),
            threadId,
            branch: recordedBranch,
            worktreePath,
          })
          .pipe(
            Effect.mapError(mapError(input, "update-thread", threadId)),
            Effect.tap(() =>
              Effect.sync(() => {
                workspaceRecorded = true;
              }),
            ),
            Effect.uninterruptible,
          );
      } else {
        workspaceRecorded = true;
      }

      if (
        reused === undefined &&
        (worktreePath !== null || createdTaskBranch) &&
        branch !== null &&
        initialMessage !== undefined &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
      ) {
        const oldBranch = branch;
        const worktreeCwd = worktreePath ?? project.workspaceRoot;
        const generatedName =
          branchName === null
            ? generateBranchNameFor(worktreeCwd, initialMessage)
            : Fiber.join(branchName);
        branchRename = yield* generatedName.pipe(
          Effect.flatMap((name) =>
            renameBranchForThreads(
              worktreeCwd,
              oldBranch,
              worktreePath,
              name,
              (renamed) => {
                createdBranch = renamed;
              },
              createdTaskFolder ?? undefined,
            ),
          ),
          Effect.tap((branch) =>
            branch === null
              ? Effect.void
              : setupTracker.update(threadId, (snapshot) => ({ ...snapshot, branch })),
          ),
          Effect.matchCauseEffect({
            onFailure: (cause) =>
              Effect.all(
                [
                  setupTracker.stageStatus(threadId, "naming", "failed", failureDetail(cause)),
                  runId === null || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : recordBranchRenameFailure(threadId, runId, oldBranch, cause),
                ],
                { discard: true },
              ),
            onSuccess: () => setupTracker.stageStatus(threadId, "naming", "done"),
          }),
          Effect.forkIn(preparationScope),
        );
      } else {
        yield* stopBranchName;
      }

      if (runId !== null && worktreePath !== null) {
        yield* threads
          .dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make(`${input.commandId}:progress:setup`),
            threadId,
            runId,
            phase: "setup",
          })
          .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
      }
      yield* setupTracker.stageStatus(threadId, "setup-script", "running");
      const setup =
        worktreePath === null || (yield* projectCommandsNow) !== "permitted"
          ? ({ status: "no-script" } as const)
          : yield* setupScripts
              .runForThread({
                threadId,
                projectId: input.projectId,
                projectCwd: project.workspaceRoot,
                worktreePath,
                canWriteCommand: projectCommandsNow.pipe(
                  Effect.map((policy) => policy === "permitted"),
                ),
                ...(tracked
                  ? {
                      observeCompletion: {
                        onOutputLine: (line: string) =>
                          setupTracker.appendTail(threadId, "setup-script", line),
                      },
                    }
                  : {}),
                project: {
                  id: project.id,
                  workspaceRoot: project.workspaceRoot,
                  scripts: project.scripts,
                },
              })
              .pipe(Effect.mapError(mapError(input, "run-setup-script", threadId)));

      let awaitAsyncSetup = Effect.void;
      if (setup.status === "started") {
        setupTerminalId = setup.terminalId;
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          setupScript: {
            name: setup.scriptName,
            command: setup.scriptCommand,
            terminalId: setup.terminalId,
          },
        }));
        if (setup.completion) {
          const awaitCompletion = Effect.gen(function* () {
            const completion = yield* setup.completion!;
            if (completion.skipped) {
              yield* setupTracker.stageStatus(threadId, "setup-script", "skipped");
              return;
            }
            // A composer may have scanned the worktree before the script linked its skills.
            yield* providerRegistry.rescanWorkspace(setup.cwd);
            yield* setupTracker.stageStatus(
              threadId,
              "setup-script",
              completion.exitCode === 0 ? "done" : "failed",
              `exited with ${completion.exitCode ?? "no exit code"}`,
            );
            if (completion.exitCode !== 0 && !setup.async)
              return yield* mapError(
                input,
                "run-setup-script",
                threadId,
              )(`Setup script exited with ${completion.exitCode ?? "no exit code"}.`);
          });
          if (setup.async) {
            // Record the result when the script ends, not after the agent starts.
            const asyncSetup = yield* awaitCompletion.pipe(
              Effect.catchCause((cause) =>
                setupTracker.stageStatus(
                  threadId,
                  "setup-script",
                  "failed",
                  failureDetail(Cause.squash(cause)),
                ),
              ),
              Effect.forkChild,
            );
            awaitAsyncSetup = Fiber.join(asyncSetup);
          } else {
            yield* awaitCompletion;
          }
        } else {
          yield* setupTracker.stageStatus(threadId, "setup-script", "done");
        }
      } else {
        yield* setupTracker.stageStatus(threadId, "setup-script", "skipped");
      }
      // The agent must start on the branch name the thread will show.
      if (branchRename !== null) yield* Fiber.join(branchRename);
      yield* setupTracker.markUncancellable(threadId);
      yield* setupTracker.stageStatus(threadId, "agent", "running");
      yield* Effect.gen(function* () {
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.release",
              commandId: CommandId.make(`${input.commandId}:release`),
              threadId,
              runId,
            })
            .pipe(Effect.mapError(mapError(input, "release-run", threadId)));
        }
        workspaceReleased = true;
        yield* releaseWorkspace;
      }).pipe(Effect.uninterruptible);
      yield* setupTracker.stageStatus(threadId, "agent", "done");
      yield* awaitAsyncSetup;
      yield* setupTracker.finish(threadId, "done");
    }).pipe(
      Effect.onError((cause) =>
        Effect.gen(function* () {
          const cancelled = Cause.hasInterruptsOnly(cause);
          // Not yet handed to a rename, so nothing will use the name.
          if (branchRename === null) yield* stopBranchName;
          if (!(cancelled && workspaceReleased)) {
            yield* setupTracker.finish(
              threadId,
              cancelled ? "cancelled" : "failed",
              cancelled ? null : failureDetail(Cause.squash(cause)),
            );
          }
          if (cancelled && !workspaceReleased && setupTerminalId)
            yield* terminals
              .close({ threadId, terminalId: setupTerminalId, deleteHistory: true })
              .pipe(Effect.ignore);
          if (
            tracked &&
            createdWorktreePath &&
            ((cancelled && !workspaceReleased) || !workspaceRecorded)
          ) {
            if (branchRename !== null) yield* Fiber.interrupt(branchRename);
            yield* stopBranchName;
            const removedPath = createdWorktreePath;
            const removedBranch = createdBranch;
            const removedTaskFolder = createdTaskFolder;
            const remove = Effect.suspend(
              (): Effect.Effect<void, GitCommandError | TaskFolderError> =>
                removedTaskFolder === null
                  ? git
                      .removeWorktree({
                        cwd: project.workspaceRoot,
                        path: removedPath,
                        force: true,
                      })
                      .pipe(
                        Effect.andThen(
                          removedBranch === null
                            ? Effect.void
                            : git
                                .deleteLocalBranch({
                                  cwd: project.workspaceRoot,
                                  refName: removedBranch,
                                  force: true,
                                })
                                .pipe(Effect.ignoreCause({ log: true })),
                        ),
                      )
                  : taskFolders
                      .remove({
                        root: removedTaskFolder,
                        force: true,
                        forget: true,
                        projectCommands: projectCommandsNow,
                        deleteBranch: removedBranch ?? undefined,
                      })
                      .pipe(
                        Effect.flatMap(({ kept }) =>
                          kept.length === 0
                            ? Effect.void
                            : Effect.fail(
                                new TaskFolderError({
                                  operation: "remove",
                                  detail: `Kept ${kept.map((entry) => entry.path).join(", ")}.`,
                                }),
                              ),
                        ),
                      ),
            );
            yield* Effect.gen(function* () {
              // An explicit launch can bind a repository inside a task folder during setup.
              if (yield* worktreeIsShared(removedTaskFolder ?? removedPath, threadId)) return;
              // Keep the binding if removal fails so a retry can find the checkout.
              yield* remove;
              yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`${input.commandId}:cancel-workspace`),
                  threadId,
                  expectedWorktreePath: workspaceRecorded ? removedPath : null,
                  worktreePath: null,
                  branch: null,
                })
                .pipe(Effect.ignore);
            }).pipe(
              Effect.catchCause((removeCause) =>
                Effect.logWarning("Failed to remove an abandoned thread worktree", {
                  commandId: input.commandId,
                  threadId,
                  path: removedPath,
                  cause: removeCause,
                }),
              ),
            );
          }
        }),
      ),
    );
  });

  const failPreparedRun = (
    input: Pick<PreparationInput, "commandId">,
    threadId: ThreadId,
    runId: RunId | null,
    cause: unknown,
    retryPersistence = true,
  ) => {
    if (runId === null) {
      return Effect.logWarning("Thread workspace preparation failed", {
        commandId: input.commandId,
        threadId,
        cause,
      });
    }
    const persistFailure = threads.dispatch({
      type: "prepared-run.fail",
      commandId: CommandId.make(`${input.commandId}:fail`),
      threadId,
      runId,
      failure: makeProviderFailure({
        cause,
        message: failureDetail(cause),
        class: "validation_error",
        retryable: false,
      }),
    });
    const runIsPreparing = threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.map((current) =>
        current.runs.some((run) => run.id === runId && run.status === "preparing"),
      ),
      // The read can fail in the same outage, which says nothing about the run.
      Effect.catchCause(() => Effect.succeed(true)),
    );
    return persistFailure.pipe(
      Effect.catchCause((persistCause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Failed to persist thread workspace preparation failure", {
            commandId: input.commandId,
            threadId,
            cause,
            persistCause,
          });
          if (
            !retryPersistence ||
            Cause.hasInterruptsOnly(persistCause) ||
            !(yield* runIsPreparing)
          )
            return;
          // A full disk rejects this write as well, and nothing else moves the run out of
          // "preparing", so it would hold the thread's queue until a restart. Retry until
          // storage recovers or the run settles another way.
          yield* persistFailure.pipe(
            // Storage failures can be defects; retry both failure channels.
            Effect.catchCauseIf(
              (retryCause) => !Cause.hasInterruptsOnly(retryCause),
              (retryCause) =>
                runIsPreparing.pipe(
                  Effect.flatMap((preparing) =>
                    preparing ? Effect.fail(retryCause) : Effect.void,
                  ),
                ),
            ),
            // oxlint-disable-next-line t3code/no-unbounded-retry -- nothing else moves the run out of preparing; ends when storage recovers, the run settles another way, or the fiber is interrupted
            Effect.retry(
              Schedule.exponential("1 second").pipe(
                Schedule.modifyDelay(({ duration }) =>
                  Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                ),
              ),
            ),
            Effect.ignoreCause,
            // Callers reach this from finalizers; shutdown must still be able to stop it.
            Effect.interruptible,
          );
        }),
      ),
    );
  };

  const reservePreparation = (commandId: CommandId) =>
    Ref.modify(scheduledLaunches, (scheduled) => {
      if (scheduled.has(commandId)) return [false, scheduled] as const;
      const next = new Set(scheduled);
      next.add(commandId);
      return [true, next] as const;
    });

  const releasePreparation = (commandId: CommandId) =>
    Ref.update(scheduledLaunches, (scheduled) => {
      const next = new Set(scheduled);
      next.delete(commandId);
      return next;
    });

  const schedulePreparation = Effect.fn("ThreadLaunchService.schedulePreparation")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
    reservation: CommandId = input.commandId,
  ) {
    // Hold before forking, so a message sent once the launch returns sees the pending worktree.
    const holdsWorkspace =
      input.workspaceStrategy.type === "worktree" || input.reusedWorktree !== undefined;
    const releaseWorkspace = holdsWorkspace
      ? yield* setupTracker.holdWorkspace(threadId)
      : Effect.void;
    const preparation = Effect.gen(function* () {
      const prepare = prepareInBackground(input, threadId, runId, releaseWorkspace);
      if (
        runId === null ||
        (input.workspaceStrategy.type !== "worktree" && input.reusedWorktree === undefined)
      ) {
        return yield* prepare;
      }
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const projection = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      if (projection.runs.find((run) => run.id === runId)?.status !== "preparing") return;
      const interruption = threads
        .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === runId &&
              (stored.event.payload.status === "starting" ||
                stored.event.payload.status === "running" ||
                stored.event.payload.status === "completed" ||
                stored.event.payload.status === "failed" ||
                stored.event.payload.status === "interrupted" ||
                stored.event.payload.status === "cancelled"),
          ),
          Stream.runHead,
          Effect.flatMap((event) =>
            Option.isSome(event) &&
            event.value.event.type === "run.updated" &&
            (event.value.event.payload.status === "interrupted" ||
              event.value.event.payload.status === "cancelled")
              ? Effect.interrupt
              : Effect.never,
          ),
        );
      yield* Effect.raceFirst(prepare, interruption);
    });
    return yield* preparation.pipe(
      Effect.onError((cause) =>
        Effect.andThen(
          // No run carries this failure, so the next message must not start in the checkout.
          runId === null && holdsWorkspace && !Cause.hasInterruptsOnly(cause)
            ? setupTracker.failWorkspace(threadId, failureDetail(Cause.squash(cause)))
            : Effect.void,
          failPreparedRun(
            input,
            threadId,
            runId,
            Cause.hasInterruptsOnly(cause) ? "Worktree setup cancelled." : Cause.squash(cause),
          ),
        ),
      ),
      Effect.ignoreCause,
      Effect.ensuring(Effect.andThen(releaseWorkspace, releasePreparation(reservation))),
      Effect.forkIn(preparationScope),
    );
  });

  const launch: ThreadLaunchService["Service"]["launch"] = Effect.fn("ThreadLaunchService.launch")(
    function* (request) {
      if (request.forkFrom !== undefined) {
        const source = yield* threads
          .getThreadRecords(request.forkFrom.threadId, [])
          .pipe(Effect.mapError(mapError(request, "create-thread")));
        const workspaceSource =
          request.forkFrom.workspaceThreadId === undefined ||
          request.forkFrom.workspaceThreadId === request.forkFrom.threadId
            ? source
            : yield* threads
                .getThreadRecords(request.forkFrom.workspaceThreadId, [])
                .pipe(Effect.mapError(mapError(request, "create-thread")));
        if (
          source.thread.projectId !== request.projectId ||
          workspaceSource.thread.projectId !== request.projectId ||
          request.workspaceStrategy.type !== "worktree" ||
          request.reuseExistingThread === true
        ) {
          return yield* mapError(
            request,
            "create-thread",
          )("A forked worktree task must start in a new isolated worktree in the same project.");
        }
      }
      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      let input: ThreadLaunchInput =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId))
          ? { ...request, workspaceStrategy: { type: "root" } }
          : request;
      const requested: SettingsModelSelection = input.modelSelection;
      if (requested.virtualModelId) {
        const settings = resolveProjectSettings(
          yield* serverSettings.getSettings.pipe(
            Effect.mapError(mapError(input, "resolve-project")),
          ),
          input.projectId,
        ).settings;
        const modelSelection = resolveVirtualModel(settings, requested);
        if (modelSelection.virtualModelId)
          return yield* mapError(
            input,
            "create-thread",
          )(
            `Virtual model '${settings.virtualModels?.[modelSelection.virtualModelId]?.name ?? modelSelection.virtualModelId}' is not bound. Configure it in Settings → Providers.`,
          );
        input = { ...input, modelSelection };
      }
      yield* ProjectCloneTracker.rejectCommandsDuringClone(cloneTracker, {
        type: "thread.create",
        projectId: input.projectId,
      }).pipe(Effect.mapError(mapError(input, "resolve-project")));
      const project = yield* projects.getById(input.projectId).pipe(
        Effect.mapError(mapError(input, "resolve-project")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(mapError(input, "resolve-project")("Project not found.")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (input.reuseExistingThread === true && input.threadId === undefined) {
        return yield* mapError(
          input,
          "update-thread",
        )("Reusing an existing thread requires a thread id.");
      }

      const launchReceipt = yield* readReceipt(input, input.commandId);
      yield* threads.assertProviderInstanceEnabled({
        projectId: input.projectId,
        commandId: input.commandId,
        instanceId: input.modelSelection.instanceId,
      });
      // Recover ids from accepted launch receipts before allocating; retries have no client id and new ids collide with receipts.
      const reusableLaunchReceipt =
        input.threadId === undefined &&
        Option.isSome(launchReceipt) &&
        launchReceipt.value.status === "accepted" &&
        launchReceipt.value.commandType ===
          (input.forkFrom === undefined ? "thread.create" : "thread.fork")
          ? launchReceipt.value
          : undefined;
      const candidateThreadId =
        input.threadId ??
        reusableLaunchReceipt?.threadId ??
        (yield* ids.allocate
          .thread({ projectId: input.projectId })
          .pipe(Effect.mapError(mapError(input, "create-thread"))));

      if (reusableLaunchReceipt !== undefined) {
        const shell = yield* threads
          .getThreadShell(candidateThreadId)
          .pipe(Effect.mapError(mapError(input, "create-thread", candidateThreadId)));
        if (shell === null) {
          return yield* mapError(input, "create-thread", candidateThreadId)("Thread not found.");
        }
        if (shell.projectId !== input.projectId) {
          return yield* mapError(
            input,
            "resolve-project",
            candidateThreadId,
          )("Project identity changed.");
        }
      }

      if (input.reuseExistingThread === true && Option.isNone(launchReceipt)) {
        yield* validateReusableThread(input, candidateThreadId);
      }

      const workspaceStrategy: ThreadLaunchWorkspaceStrategy =
        input.workspaceStrategy.type === "root" &&
        project.workspaceConfig === undefined &&
        Option.isNone(launchReceipt)
          ? Option.match(
              yield* managedFolders
                .folderForThread({
                  projectId: input.projectId,
                  threadId: candidateThreadId,
                  text: input.initialMessage?.text ?? input.title,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", candidateThreadId))),
              {
                onNone: () => input.workspaceStrategy,
                onSome: (worktreePath) => ({ type: "existing_worktree", worktreePath }),
              },
            )
          : input.workspaceStrategy;
      const initialBranch = yield* Effect.interruptible(
        launchBranch(workspaceStrategy, project.workspaceRoot),
      );
      const initialWorktreePath =
        workspaceStrategy.type === "existing_worktree" ? workspaceStrategy.worktreePath : null;
      const initialMessage =
        input.initialMessage === undefined
          ? undefined
          : {
              messageId:
                input.initialMessage.messageId ??
                (yield* ids.allocate
                  .message({ threadId: candidateThreadId, ordinal: 1 })
                  .pipe(Effect.mapError(mapError(input, "dispatch-message", candidateThreadId)))),
              text: input.initialMessage.text,
              ...(input.initialMessage.scheduledTaskId === undefined
                ? {}
                : { scheduledTaskId: input.initialMessage.scheduledTaskId }),
              ...(input.initialMessage.senderThreadId === undefined
                ? {}
                : { senderThreadId: input.initialMessage.senderThreadId }),
              ...(input.initialMessage.linkedSender === undefined
                ? {}
                : { linkedSender: input.initialMessage.linkedSender }),
              attachments: input.initialMessage.attachments,
              ...(input.initialMessage.context ? { context: input.initialMessage.context } : {}),
              ...(input.initialMessage.outputSchema === undefined
                ? {}
                : { outputSchema: input.initialMessage.outputSchema }),
              ...(input.generateTitle === true ? { titleSeed: input.title } : {}),
            };
      const claimDispatch =
        input.forkFrom !== undefined
          ? threads.dispatch({
              type: "thread.fork",
              commandId: input.commandId,
              sourceThreadId: input.forkFrom.threadId,
              ...(input.forkFrom.workspaceThreadId === undefined
                ? {}
                : { workspaceThreadId: input.forkFrom.workspaceThreadId }),
              targetThreadId: candidateThreadId,
              sourcePoint: { type: "run", runId: input.forkFrom.runId },
              isolateWorkspace: true,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              title: input.title,
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
          : input.reuseExistingThread === true
            ? threads.dispatch({
                type: "thread.metadata.update",
                commandId: input.commandId,
                threadId: candidateThreadId,
                expectedEmpty: true,
              })
            : threads.dispatch({
                type: "thread.create",
                commandId: input.commandId,
                threadId: candidateThreadId,
                projectId: input.projectId,
                title: input.title,
                ...(input.titleRenamed === true ? { titleRenamed: true } : {}),
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
                branch: initialBranch,
                worktreePath: initialWorktreePath,
                ...(input.group === undefined ? {} : { group: input.group }),
                ...(input.readOnlyWorkspace === true ? { readOnlyWorkspace: true } : {}),
                ...(input.importedNativeThread === undefined
                  ? {}
                  : { importedNativeThread: input.importedNativeThread }),
                ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
                ...(input.delegatedFrom === undefined
                  ? {}
                  : { delegatedFrom: input.delegatedFrom }),
                ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
                createdBy: input.createdBy,
                creationSource: input.creationSource,
                ...(initialMessage === undefined
                  ? {}
                  : { initialMessage: { ...initialMessage, workspaceStrategy } }),
              });
      const claimed = yield* claimDispatch.pipe(
        Effect.mapError(
          mapError(
            input,
            input.reuseExistingThread === true ? "update-thread" : "create-thread",
            candidateThreadId,
          ),
        ),
      );
      const threadId =
        claimed.storedEvents.find((stored) => stored.event.type.startsWith("thread."))?.event
          .threadId ?? candidateThreadId;
      const committedThread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(mapError(input, "resolve-project", threadId)));
      if (committedThread?.projectId !== input.projectId) {
        return yield* mapError(input, "resolve-project", threadId)("Project identity changed.");
      }
      let runId: RunId | null = null;
      let messageSequence: number | undefined;
      let messageWasAlreadyAccepted = false;
      if (initialMessage !== undefined) {
        // A new thread's claim carries its first message. A reused thread, or a replayed
        // claim that carried none, takes it in a command of its own.
        let accepted = claimed;
        if (!claimed.storedEvents.some((stored) => stored.event.type === "run.created")) {
          const messageCommandId = initialMessageCommandId(input.commandId);
          const messageReceipt = yield* readReceipt(input, messageCommandId);
          messageWasAlreadyAccepted = Option.isSome(messageReceipt);
          accepted = yield* threads
            .dispatch({
              ...initialMessage,
              type: "message.dispatch",
              commandId: messageCommandId,
              threadId,
              modelSelection: input.modelSelection,
              dispatchMode: { type: "defer_start", workspaceStrategy },
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(
              // An agent's launch can land on a thread that a replay, or a concurrent
              // launch with the same key, created with broader modes. The orchestrator
              // refuses the message under the thread's lock; the user's own clients
              // launch into their own drafts, whatever modes those hold.
              input.createdBy === "agent"
                ? Effect.provideService(DispatchModeLimit, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  })
                : (effect) => effect,
              Effect.mapError(mapError(input, "dispatch-message", threadId)),
            );
        }
        // A concurrent retry can read no receipt and still replay the dispatch.
        messageWasAlreadyAccepted ||= accepted.replayed === true;
        messageSequence = accepted.sequence;
        const runCreated = accepted.storedEvents.find(
          (stored) => stored.event.type === "run.created",
        );
        runId = runCreated?.event.type === "run.created" ? runCreated.event.payload.id : null;
        if (runId === null) {
          return yield* mapError(
            input,
            "dispatch-message",
            threadId,
          )("Initial message was accepted without a durable run.");
        }
      }

      // Fork preparation before the full projection read; it is only part of the reply.
      // An empty launch has no run to resume: its retry prepares the worktree again
      // while the thread has none, as an interrupted or cancelled setup leaves it.
      const resumesEmptyWorktree =
        runId === null &&
        Option.isSome(launchReceipt) &&
        workspaceStrategy.type === "worktree" &&
        committedThread.worktreePath === null;
      const shouldSchedule = runId !== null || Option.isNone(launchReceipt) || resumesEmptyWorktree;
      let preparationFiber: Fiber.Fiber<void, never> | null = null;
      if (shouldSchedule && (yield* reservePreparation(input.commandId))) {
        preparationFiber = yield* Effect.gen(function* () {
          // An overlapping retry may have bound a worktree and released the reservation
          // since `committedThread` was read; only a read under the reservation is current.
          if (resumesEmptyWorktree) {
            const latest = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
            if (latest?.worktreePath !== null) {
              yield* releasePreparation(input.commandId);
              return null;
            }
          }
          const current =
            runId === null
              ? null
              : yield* threads
                  .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
                  .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
          if (
            current !== null &&
            !current.runs.some((run) => run.id === runId && run.status === "preparing")
          ) {
            yield* releasePreparation(input.commandId);
            return null;
          }
          const boundWorktreePath = current?.thread.worktreePath ?? null;
          // A retry prepares the workspace the accepted launch asked for, not the
          // retry's own strategy, whose defaults may resolve differently.
          const accepted = current?.runs.find((run) => run.id === runId)?.workspacePreparation;
          const retryStrategy =
            Option.isSome(launchReceipt) && accepted?.type === "root"
              ? accepted
              : workspaceStrategy;
          const preparationStrategy: ThreadLaunchWorkspaceStrategy =
            Option.isSome(launchReceipt) &&
            (accepted?.type === "worktree" || accepted?.type === "existing_worktree")
              ? accepted
              : Option.isSome(launchReceipt) &&
                  retryStrategy.type === "root" &&
                  boundWorktreePath !== null
                ? {
                    type: "existing_worktree",
                    worktreePath: boundWorktreePath,
                    branch: retryStrategy.branch,
                  }
                : retryStrategy;
          // The thread's link decides, as it does when preparation is retried: a request
          // that reuses a thread names none.
          const { linkOrigin: _requestLinkOrigin, ...preparation } = input;
          // The accepted run's message says who asked, as it does when preparation is
          // retried: a request that repeats the launch may name someone else.
          const acceptedRun = current?.runs.find((run) => run.id === runId);
          const acceptedMessages =
            acceptedRun === undefined
              ? null
              : (yield* threads
                  .getThreadRecords(threadId, ["messages"], {
                    messageIds: [acceptedRun.userMessageId],
                  })
                  .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))).messages;
          const askedBy =
            current === null || acceptedRun === undefined || acceptedMessages === null
              ? input.createdBy === "agent"
                ? { askedByAgent: { threadId: input.initialMessage?.senderThreadId } }
                : {}
              : askedByAgent(
                  current.thread,
                  acceptedMessages.find((message) => message.id === acceptedRun.userMessageId),
                );
          // The earlier attempt's workspace commands are already recorded, so a resumed
          // setup needs its own ids to bind the new worktree.
          const commandId = resumesEmptyWorktree
            ? CommandId.make(`${input.commandId}:resume:${yield* randomUuidV4}`)
            : input.commandId;
          return yield* schedulePreparation(
            {
              ...preparation,
              commandId,
              ...askedBy,
              workspaceStrategy: preparationStrategy,
              ...(committedThread.linkOrigin === undefined
                ? {}
                : { linkOrigin: committedThread.linkOrigin }),
            },
            threadId,
            runId,
            input.commandId,
          );
        }).pipe(Effect.onError(() => releasePreparation(input.commandId)));
      }
      const projection = yield* threads
        .getThreadProjection(threadId)
        .pipe(Effect.mapError(mapError(input, "create-thread", threadId)));

      if (
        input.forkFrom !== undefined &&
        projection.thread.worktreePath === null &&
        projection.thread.workspace?.mode !== "isolated"
      ) {
        if (preparationFiber === null && (yield* setupTracker.get(threadId)) === null) {
          if (runId === null) {
            yield* threads
              .dispatch({
                type: "thread.delete",
                commandId: CommandId.make(`${input.commandId}:cleanup`),
                threadId,
                onlyIfUnused: true,
              })
              .pipe(Effect.ignore);
          }
          return yield* mapError(
            input,
            "provision-worktree",
            threadId,
          )("Isolated worktree setup was interrupted. Try creating the worktree task again.");
        }
        yield* Effect.raceFirst(
          threads.streamStoredEventsFrom({ threadId }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "thread.metadata-updated" &&
                (stored.event.payload.worktreePath != null ||
                  stored.event.payload.workspace?.mode === "isolated"),
            ),
            Stream.runHead,
            Effect.mapError(mapError(input, "provision-worktree", threadId)),
          ),
          preparationFiber !== null
            ? Fiber.join(preparationFiber)
            : setupTracker.stream({ threadId }).pipe(
                Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
                Stream.runHead,
              ),
        );
      }
      const preparedProjection =
        input.forkFrom === undefined
          ? projection
          : yield* threads
              .getThreadProjection(threadId)
              .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
      if (
        input.forkFrom !== undefined &&
        preparedProjection.thread.worktreePath === null &&
        preparedProjection.thread.workspace?.mode !== "isolated"
      ) {
        const setup = yield* setupTracker.get(threadId);
        if (runId === null) {
          yield* threads
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`${input.commandId}:cleanup`),
              threadId,
              onlyIfUnused: true,
            })
            .pipe(Effect.ignore);
        }
        return yield* mapError(
          input,
          "provision-worktree",
          threadId,
        )(setup?.error ?? "Isolated worktree setup did not complete.");
      }
      return {
        threadId,
        projection: preparedProjection,
        // An attempt that failed after claiming the thread recorded nothing, so
        // only a repeat of the final write counts as resumed.
        resumed:
          input.initialMessage === undefined
            ? Option.isSome(launchReceipt) || claimed.replayed === true
            : messageWasAlreadyAccepted,
        ...(messageSequence === undefined ? {} : { sequence: messageSequence }),
      };
    },
    // The message commits a preparing run that only this call schedules, so a
    // caller that goes away must not stop the launch between the two.
    Effect.uninterruptible,
  );

  const prepareRun: ThreadLaunchService["Service"]["prepareRun"] = Effect.fn(
    "ThreadLaunchService.prepareRun",
  )(function* (input) {
    const scheduled = yield* Effect.gen(function* () {
      const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"], {
        runIds: [input.runId],
      });
      const run = runs.find((candidate) => candidate.id === input.runId);
      const workspacePreparation = run?.workspacePreparation;
      if (run?.status !== "preparing" || workspacePreparation === undefined) return;
      if (!(yield* reservePreparation(input.commandId))) return;
      yield* scheduleRunPreparation(input, thread, run, workspacePreparation).pipe(
        Effect.onError(() => releasePreparation(input.commandId)),
      );
    }).pipe(Effect.exit);
    if (Exit.isFailure(scheduled)) {
      yield* failPreparedRun(
        input,
        input.threadId,
        input.runId,
        Cause.squash(scheduled.cause),
        false,
      );
    }
  });

  const retryPreparation: ThreadLaunchService["Service"]["retryPreparation"] = Effect.fn(
    "ThreadLaunchService.retryPreparation",
  )(function* (input) {
    const retry = yield* setupTracker.trackWorkspaceRetry(input.threadId);
    const { runs } = yield* threads
      .getThreadRecords(input.threadId, ["runs"], { runIds: [input.runId] })
      .pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorProjectionError({ threadId: input.threadId, cause }),
        ),
      );
    // The interrupted preparation can still be removing its checkout.
    if (runs[0]?.status === "interrupted")
      yield* Effect.raceFirst(setupTracker.awaitWorkspaceRelease(input.threadId), retry.awaitStop);
    return yield* Effect.gen(function* () {
      const dispatched = yield* threads
        .dispatch({
          type: "prepared-run.retry",
          commandId: input.commandId,
          threadId: input.threadId,
          runId: input.runId,
        })
        .pipe(Effect.provideService(WorktreeSetupTracker.WorkspaceRetryStopped, retry.isStopped));
      yield* prepareRun(input);
      return dispatched;
    }).pipe(Effect.uninterruptible);
  }, Effect.scoped);

  const scheduleRunPreparation = Effect.fn("ThreadLaunchService.scheduleRunPreparation")(function* (
    input: ThreadLaunchPreparationInput,
    thread: OrchestrationV2ThreadProjection["thread"],
    run: OrchestrationV2ThreadProjection["runs"][number],
    workspacePreparation: ThreadLaunchWorkspaceStrategy,
  ) {
    const { messages } = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    const reuse =
      workspacePreparation.type === "worktree" &&
      thread.worktreePath !== null &&
      thread.branch !== null
        ? {
            strategy: {
              type: "existing_worktree" as const,
              worktreePath: thread.worktreePath,
              branch: thread.branch,
            },
            reusedWorktree: { baseRef: workspacePreparation.baseRef },
          }
        : null;
    return yield* schedulePreparation(
      {
        commandId: input.commandId,
        projectId: thread.projectId,
        workspaceStrategy: reuse?.strategy ?? workspacePreparation,
        ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
        ...askedByAgent(thread, message),
        ...(reuse === null ? {} : { reusedWorktree: reuse.reusedWorktree }),
        ...(message === undefined
          ? {}
          : {
              initialMessage: {
                text: message.text,
                attachments: message.attachments,
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.context ? { context: message.context } : {}),
                ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
              },
            }),
      },
      input.threadId,
      run.id,
    );
  });

  const resolveClientWorkspaceStrategy: ThreadLaunchService["Service"]["resolveClientWorkspaceStrategy"] =
    Effect.fn("ThreadLaunchService.resolveClientWorkspaceStrategy")(function* (input) {
      const strategy = input.workspaceStrategy;
      if (strategy.type !== "worktree") return strategy;
      const { baseRef, plainProjectBaseRef, ...worktree } = strategy;
      const hasSelectedRepositories = (worktree.repositories?.length ?? 0) > 0;
      if (baseRef !== undefined && hasSelectedRepositories) return { ...worktree, baseRef };
      if (yield* isNonGitProject(input.projectId)) {
        if (!hasSelectedRepositories) {
          const taskPlan = yield* taskFolders
            .plan({ projectId: input.projectId })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (taskPlan === null) return { type: "root" };
        }
        return { ...worktree, baseRef: baseRef ?? plainProjectBaseRef ?? "HEAD" };
      }
      if (baseRef !== undefined) return { ...worktree, baseRef };
      if (input.commandId !== undefined) {
        const receipt = yield* receipts
          .getByCommandId(
            input.reuseExistingThread ? initialMessageCommandId(input.commandId) : input.commandId,
          )
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(receipt) &&
          receipt.value.status === "accepted" &&
          receipt.value.commandType ===
            (input.reuseExistingThread ? "message.dispatch" : "thread.create") &&
          (input.threadId === undefined || receipt.value.threadId === input.threadId)
        ) {
          return { ...worktree, baseRef: plainProjectBaseRef ?? "HEAD" };
        }
      }
      return yield* new ThreadLaunchBaseRefRequiredError();
    });

  const childWorktreeRepositories: ThreadLaunchService["Service"]["childWorktreeRepositories"] =
    Effect.fn("ThreadLaunchService.childWorktreeRepositories")(function* (input) {
      const parentFolder =
        input.parentWorktreePath === null
          ? null
          : yield* taskFolders.find(input.parentWorktreePath);
      const repositories = parentFolder?.repositories.map((repository) => ({
        path: repository.repositoryPath,
      }));
      const taskPlan = yield* taskFolders.plan({
        projectId: input.projectId,
        repositories,
        // A parent at the project root could not choose repositories, so take all of them.
        uncapped: input.parentWorktreePath === null,
      });
      yield* TaskFolders.requireSomeRepository(taskPlan);
      return (
        repositories ?? taskPlan?.repositories.map(({ path: folderPath }) => ({ path: folderPath }))
      );
    });

  return ThreadLaunchService.of({
    launch,
    checkWorktreeBase,
    isNonGitProject,
    childWorktreeRepositories,
    resolveClientWorkspaceStrategy,
    retryPreparation,
    prepareRun,
  });
});

export const layer = Layer.effect(ThreadLaunchService, make);
