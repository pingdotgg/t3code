// @effect-diagnostics nodeBuiltinImport:off - the setup marker needs a bounded read with O_NOFOLLOW and O_NONBLOCK.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import { setupMarkers } from "../../../../scripts/lib/worktree-setup-proof.ts";
import { isProcessAlive } from "@t3tools/shared/processProbe";
import {
  CommandId,
  type MessageId,
  ProjectId,
  type RunId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  GitCommandError,
  type GitManagerServiceError,
  TextGenerationError,
} from "@t3tools/contracts/git";
import type { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2LaunchedFrom,
  type SpawnScopeKey,
  type ThreadWork,
  threadWork,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ProviderThreadNativeMetadata,
  isDelegatedAppThread,
  orchestrationV2RunAwaitsMemory,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2WorkflowOrigin,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { RepoCapBypass } from "@t3tools/contracts/repoCap";
import type { ThreadFolder } from "@t3tools/contracts/threadFolders";
import type { ThreadTag } from "@t3tools/contracts/threadTags";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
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
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  formatGeneratedBranchName,
  isTemporaryWorktreeBranch,
} from "@t3tools/shared/git";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { isLostConnection } from "../vcs/GitVcsDriverCore.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { parseGitCloneProgressLine } from "../project/gitCloneProgress.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { LaunchJournal } from "../scheduledTasks/LaunchJournal.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { TextGenerationAttribution } from "../textGeneration/TextGenerationUsage.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as Orchestrator from "./Orchestrator.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
const BRANCH_NAME_TIMEOUT = "20 seconds";

export type ThreadLaunchWorkspaceStrategy = OrchestrationV2ThreadLaunchWorkspaceStrategy;

export interface ThreadLaunchInitialMessage {
  readonly demandId?: string | null;
  readonly messageId?: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly crossProviderFailoverFrom?: ProviderInstanceId;
  readonly routingConstraints?: AutoRoutingConstraints;
  readonly senderThreadId?: ThreadId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?:
    | import("@t3tools/contracts/composerContext").OrchestrationMessageContext
    | undefined;
  /** Ask the first run for a result as data matching this JSON Schema. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
}

export interface ThreadLaunchInput extends ThreadWork {
  readonly onMilestone?: (
    milestone: "chat_created" | "prompt_sent",
    threadId: ThreadId,
  ) => Effect.Effect<void>;
  readonly commandId: CommandId;
  readonly requestedAtMs?: number;
  readonly threadId?: ThreadId;
  readonly reuseExistingThread?: boolean;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly generateTitle?: boolean;
  /** The caller chose `title`, so a first message keeps it. */
  readonly titleRenamed?: boolean;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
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
  /** The chat on this server whose agent launched this one. */
  readonly launchedFrom?: OrchestrationV2LaunchedFrom;
  /** The sidebar folder a newly created thread starts in; a reused thread keeps its own. */
  readonly folder?: ThreadFolder;
  /** The workflow run this thread is an agent step of. */
  readonly workflowRun?: OrchestrationV2WorkflowOrigin;
  /** Initial tags for a newly created thread (e.g. non-implementation delegated role). */
  readonly tags?: ReadonlyArray<ThreadTag>;
  /** Why the launch skipped the repository cap, recorded on the new thread. */
  readonly repoCapBypass?: RepoCapBypass;
  /** The work the launch named, recorded on the new thread. */
  readonly scopeKey?: SpawnScopeKey;
}

type PreparationInput = Pick<
  ThreadLaunchInput,
  "commandId" | "projectId" | "workspaceStrategy" | "initialMessage" | "linkOrigin"
> & {
  readonly reusedWorktree?: { readonly baseRef: string; readonly exactCommit?: true };
  readonly delegated: boolean;
  /** Set when an agent asked for this run, with the thread it asked from if it has one. */
  readonly askedByAgent?: { readonly threadId: ThreadId | undefined };
};

export interface ThreadLaunchPreparationInput {
  readonly automatic?: boolean | undefined;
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

export class ThreadLaunchError extends Schema.TaggedError<ThreadLaunchError>()(
  "ThreadLaunchError",
  {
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
  },
) {
  override get message(): string {
    return `Thread launch ${this.commandId} failed during ${this.operation}.`;
  }
}

/**
 * The lookup that established the base ref is unusable: the checkout alone, a checkout with no
 * remote, every remote (`remoteNames`) answering that it lacks the commit, or a remote
 * (`remoteNames[0]`) giving an object that is no commit.
 */
export const ThreadLaunchBaseRefLookup = Schema.Literals([
  "checkout",
  "no-remote",
  "remotes-lack-commit",
  "not-a-commit",
]);
export type ThreadLaunchBaseRefLookup = typeof ThreadLaunchBaseRefLookup.Type;

export class ThreadLaunchBaseRefError extends Schema.TaggedError<ThreadLaunchBaseRefError>()(
  "ThreadLaunchBaseRefError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    baseRef: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    lookup: ThreadLaunchBaseRefLookup,
    remoteNames: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const project = `project "${this.projectTitle}" (${this.workspaceRoot})`;
    switch (this.lookup) {
      case "checkout":
        return `Base ref "${this.baseRef}" does not resolve to a commit in ${project}.`;
      case "no-remote":
        return `Base ref "${this.baseRef}" is not in ${project}, which has no Git remote to fetch it from.`;
      case "remotes-lack-commit":
        return `Base ref "${this.baseRef}" is not in ${project}, and none of its remotes (${this.remoteNames.join(", ")}) has that commit.`;
      case "not-a-commit":
        return `Base ref "${this.baseRef}" names an object from remote ${this.remoteNames[0]} that is not a commit, in ${project}.`;
    }
  }
}

export class ThreadLaunchBranchExistsError extends Schema.TaggedError<ThreadLaunchBranchExistsError>()(
  "ThreadLaunchBranchExistsError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" already exists in project "${this.projectTitle}".`;
  }
}

export class ThreadLaunchBranchConflictError extends Schema.TaggedError<ThreadLaunchBranchConflictError>()(
  "ThreadLaunchBranchConflictError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
    conflictingBranch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" cannot be created in project "${this.projectTitle}": branch "${this.conflictingBranch}" exists.`;
  }
}

export class ThreadLaunchNotRepositoryError extends Schema.TaggedError<ThreadLaunchNotRepositoryError>()(
  "ThreadLaunchNotRepositoryError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Project "${this.projectTitle}" (${this.workspaceRoot}) is not a Git repository.`;
  }
}
type BaseRefRefusal = Pick<ThreadLaunchBaseRefError, "lookup" | "remoteNames">;

export const isCommitSha = (ref: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref);

export const resolveExactWorktreeCommit = Effect.fn(
  "ThreadLaunchService.resolveExactWorktreeCommit",
)(function* (
  git: Pick<GitVcsDriver.GitVcsDriver["Service"], "resolveCommit" | "fetchCommit">,
  cwd: string,
  commit: string,
  options: { readonly fetch?: boolean; readonly preferredRemote?: string } = {},
) {
  if (!isCommitSha(commit)) return false;
  const resolves = git.resolveCommit({ cwd, revision: commit }).pipe(
    Effect.map(({ commitSha }) => commitSha === commit),
    Effect.orElseSucceed(() => false),
  );
  if (yield* resolves) return true;
  if (!options.fetch) return false;
  yield* git
    .fetchCommit({
      cwd,
      commitSha: commit,
      preferredRemote: options.preferredRemote,
    })
    .pipe(Effect.ignore);
  return yield* resolves;
});

const SETUP_IDLE_LIMIT = "10 minutes";
const SETUP_TOTAL_LIMIT = "30 minutes";

// Only this attempt's output extends the wait. A live PID or a noisy script cannot hold it forever.
const setupDeadline = Effect.fn("ThreadLaunchService.setupDeadline")(function* (
  lastOutputNanos: Effect.Effect<bigint | null>,
) {
  const start = yield* Clock.monotonicTimeNanos;
  const limit = start + Duration.toNanosUnsafe(SETUP_TOTAL_LIMIT);
  const idle = Duration.toNanosUnsafe(SETUP_IDLE_LIMIT);
  let remaining = idle;
  while (remaining > 0n) {
    yield* Effect.sleep(Duration.nanos(remaining));
    const now = yield* Clock.monotonicTimeNanos;
    if (now >= limit) return `${SETUP_TOTAL_LIMIT} total`;
    const last = (yield* lastOutputNanos) ?? start;
    const deadline = last + idle;
    remaining = (deadline < limit ? deadline : limit) - now;
  }
  return `${SETUP_IDLE_LIMIT} without setup output`;
});

// The marker is worktree content. A nonblocking, bounded read keeps a replaced marker from holding startup.
const readSetupPid = async (directory: string, marker: string) => {
  try {
    if (!(await NodeFSP.lstat(directory)).isDirectory()) return null;
    if (!(await NodeFSP.lstat(marker)).isFile()) return null;
    const file = await NodeFSP.open(
      marker,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!(await file.stat()).isFile()) return null;
      const buffer = Buffer.alloc(32);
      const { bytesRead } = await file.read(buffer);
      const text = buffer.toString("utf8", 0, bytesRead);
      const pid = Number(text);
      return /^[1-9]\d*\n?$/.test(text) && pid <= 2_147_483_647 ? pid : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
};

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
      input: Pick<ThreadLaunchInput, "projectId" | "workspaceStrategy"> & {
        /** Skips the check when this launch was already accepted, so its retry replays. */
        readonly commandId?: CommandId;
      },
    ) => Effect.Effect<
      void,
      | ThreadLaunchBaseRefError
      | ThreadLaunchBranchExistsError
      | ThreadLaunchBranchConflictError
      | ThreadLaunchNotRepositoryError
      | TaskFolderError
    >;
    /** True only when the project's folder is known not to be a Git repository. */
    readonly isNonGitProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    /** A plain project can still provide a worktree through its tracked repositories or custom layout. */
    readonly hasTaskFolder: (projectId: ProjectId) => Effect.Effect<boolean, TaskFolderError>;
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
const isGitCommandError = Schema.is(GitCommandError);

// The setup works again once the network is back.
function lostConnection(error: unknown): boolean {
  const cause = isThreadLaunchError(error) ? error.cause : error;
  return isGitCommandError(cause) && isLostConnection(cause);
}

function failureDetail(error: unknown): string {
  if (isThreadLaunchError(error)) {
    const cause = error.cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `Workspace preparation failed during ${error.operation.replaceAll("-", " ")}: ${detail}`;
  }
  return `Workspace preparation failed: ${error instanceof Error ? error.message : String(error)}`;
}

const make = Effect.gen(function* () {
  const journal = yield* LaunchJournal;
  const projects = yield* ProjectService.ProjectService;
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
  const eventSink = yield* EventSink.EventSinkV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A project-folder or existing-worktree launch that names no branch records the folder's checkout.
  const launchBranch = (strategy: ThreadLaunchWorkspaceStrategy, workspaceRoot: string) =>
    strategy.branch !== undefined
      ? Effect.succeed(strategy.branch)
      : strategy.type === "root"
        ? git.currentBranch(workspaceRoot).pipe(Effect.orElseSucceed(() => null))
        : strategy.type === "existing_worktree"
          ? git.currentBranch(strategy.worktreePath).pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null);
  const preparationScope = yield* Scope.make("sequential");
  // Preparation belongs to the run, so a replayed launch and a retry share one reservation.
  // The value is the command that owns it.
  const scheduledLaunches = yield* Ref.make<ReadonlyMap<string, CommandId>>(new Map());
  yield* Effect.addFinalizer(() => Scope.close(preparationScope, Exit.void));

  const mapError =
    (
      input: Pick<PreparationInput, "commandId" | "projectId">,
      operation: ThreadLaunchError["operation"],
      threadId?: ThreadId,
    ) =>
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
            id: yield* ids.allocate.event(),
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

  /**
   * Fetches `sha`, which the checkout lacks, from the project's remotes, starting with the matched remote or primary. The
   * refusal when it is still no commit here: a fetched SHA may name a tree or blob.
   */
  const fetchCommitFromRemotes = Effect.fn("ThreadLaunchService.fetchCommitFromRemotes")(function* (
    cwd: string,
    sha: string,
    preferredRemote: string | undefined,
  ) {
    const { fetchedFrom, remoteNames } = yield* git.fetchCommit({
      cwd,
      commitSha: sha,
      preferredRemote,
    });
    if (fetchedFrom === null)
      return {
        lookup: remoteNames.length === 0 ? "no-remote" : "remotes-lack-commit",
        remoteNames,
      } satisfies BaseRefRefusal;
    if (yield* git.hasCommit({ cwd, refName: sha })) return undefined;
    return { lookup: "not-a-commit", remoteNames: [fetchedFrom] } satisfies BaseRefRefusal;
  });

  const checkWorktreeBase: ThreadLaunchService["Service"]["checkWorktreeBase"] = Effect.fn(
    "ThreadLaunchService.checkWorktreeBase",
  )(function* (input) {
    const strategy = input.workspaceStrategy;
    if (strategy.type !== "worktree") return;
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
    if (Option.isSome(receipt) && receipt.value.status === "accepted") return;
    const project = Option.getOrUndefined(projectOption);
    if (project === undefined) return;
    const cwd = project.workspaceRoot;
    if (strategy.exactCommit) {
      if (
        isScratch ||
        (yield* isNonGitProject(project.id)) ||
        !(yield* resolveExactWorktreeCommit(git, cwd, strategy.baseRef, {
          fetch: true,
          ...(strategy.preferredRemote === undefined
            ? {}
            : { preferredRemote: strategy.preferredRemote }),
        }))
      ) {
        return yield* new ThreadLaunchBaseRefError({
          projectId: project.id,
          projectTitle: project.title,
          workspaceRoot: cwd,
          baseRef: strategy.baseRef,
          lookup: "checkout",
          remoteNames: [],
        });
      }
    }
    // launch() turns a Scratch worktree request into a root launch.
    if (isScratch) return;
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
        strategy.exactCommit || baseRef.startsWith(":")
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
    if (repositoryRoot === null)
      return yield* new ThreadLaunchNotRepositoryError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: cwd,
      });
    const unresolved = yield* Effect.gen(function* () {
      // `git worktree add` reads `-` as the previous checkout.
      if (hasBaseCommit) return undefined;
      // A commit names no remote branch, so the remote lookup below would find `origin` for any
      // hash and call a commit the remote does not hold resolved.
      if (strategy.startFromOrigin === true && isCommitSha(baseRef)) {
        const refusal = yield* fetchCommitFromRemotes(cwd, baseRef, strategy.preferredRemote);
        return refusal === undefined ? undefined : { project, ...refusal };
      }
      const remote =
        strategy.startFromOrigin === true
          ? yield* git.resolveWorktreeBaseRemote({ cwd, refName: baseRef })
          : undefined;
      // Preparation fetches the branch, and Git says then whether the remote has it.
      if (
        remote &&
        (yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseRef, remote })) !== null
      )
        return undefined;
      // git worktree add accepts remote-tracking branches; let Git decide when any matching ref exists.
      if (yield* git.hasRefNamed({ cwd, refName: baseRef })) return undefined;
      if (!(yield* git.hasCommit({ cwd, refName: "HEAD" }))) return undefined;
      return {
        project,
        lookup:
          remote === null ? "no-remote" : remote !== undefined ? "remotes-lack-commit" : "checkout",
        remoteNames: remote ? [remote.remoteName] : [],
      } satisfies BaseRefRefusal & { project: typeof project };
    }).pipe(
      // The launch reads the base again and reports inside the thread what fails then.
      Effect.tapError((cause) =>
        Effect.logWarning("Thread worktree base check failed", {
          projectId: input.projectId,
          baseRef,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    if (unresolved !== undefined)
      return yield* new ThreadLaunchBaseRefError({
        projectId: unresolved.project.id,
        projectTitle: unresolved.project.title,
        workspaceRoot: unresolved.project.workspaceRoot,
        baseRef,
        lookup: unresolved.lookup,
        remoteNames: unresolved.remoteNames,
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
            Effect.orElseSucceed(() => ({ fetchFailed: true as const, base: null })),
          );
        if (remoteBase.base !== null) {
          return {
            startRef: remoteBase.base.commitSha,
            baseRefName: `refs/remotes/${remoteBase.base.remoteRefName}`,
          };
        }
        // A completed fetch that found no branch means the branch is gone and its
        // tracking ref is stale; only a failed fetch can fall back to it.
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

    const reused = input.reusedWorktree;
    const pinnedCommit =
      input.workspaceStrategy.type === "worktree" && input.workspaceStrategy.exactCommit
        ? input.workspaceStrategy.baseRef
        : reused?.exactCommit
          ? reused.baseRef
          : undefined;
    const waitForPinnedSetup = runId !== null && input.delegated && pinnedCommit !== undefined;
    const tracked = input.workspaceStrategy.type === "worktree" || reused !== undefined;
    let createdWorktreePath: string | null = null;
    let createdBranch: string | null = null;
    let createdTaskFolder: string | null = null;
    let setupTerminalId: string | null = null;
    let stopSetupObserver = Effect.void;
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
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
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
      const initialMessage = input.initialMessage;
      const generateBranchNameFor = Effect.fn("ThreadLaunchService.generateBranchNameFor")(
        function* (cwd: string, message: ThreadLaunchInitialMessage) {
          const settings = resolveProjectSettings(
            yield* serverSettings.getSettings,
            input.projectId,
          ).settings;
          const modelSelection =
            settings.sourceControlWriterModelSelection === null
              ? settings.textGenerationModelSelection
              : ServerSettings.resolveSourceControlWriterModelSelection(
                  settings,
                  yield* providerRegistry.getProviders,
                  input.projectId,
                );
          // The name serves the run this launch prepares, so its call is charged to that demand.
          const demandId =
            runId === null
              ? null
              : yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
                  Effect.map((records) => records.runs[0]?.demandId ?? null),
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "Could not read the launch run's demand; its branch name stays unattributed",
                      { threadId, cause },
                    ).pipe(Effect.as(null)),
                  ),
                );
          return yield* textGeneration
            .generateBranchName({
              naming: {
                mode: settings.branchNamingMode,
                prefix: settings.branchNamePrefix,
                instructions: settings.branchNameInstructions,
              },
              cwd,
              message: message.text,
              attachments: message.attachments,
              ...(message.context ? { context: message.context } : {}),
              modelSelection,
              projectId: input.projectId,
            })
            .pipe(
              Effect.provideService(TextGenerationAttribution, { threadId, demandId }),
              Effect.timeoutOrElse({
                duration: BRANCH_NAME_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    new TextGenerationError({
                      operation: "generateBranchName",
                      detail: `Timed out after ${BRANCH_NAME_TIMEOUT}.`,
                    }),
                  ),
              }),
              Effect.map((result) => ({
                branch: result.branch,
                exactName: settings.branchNamingMode === "custom",
              })),
            );
        },
      );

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
        if (settings?.branchNamingMode === "static") {
          branch = formatGeneratedBranchName(branch.slice(-8), {
            mode: "static",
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
      // Setup and the agent wait for this LLM call; start it now so it overlaps fetch and checkout.
      const branchName =
        reused === undefined &&
        initialMessage !== undefined &&
        (input.workspaceStrategy.type === "worktree" || worktreePath !== null) &&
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
          .plan({ projectId: project.id, repositories: input.workspaceStrategy.repositories })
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
        const requestedBaseRef = input.workspaceStrategy.baseRef;
        let startRef = input.workspaceStrategy.baseRef;
        let baseRefName = input.workspaceStrategy.baseRef;
        const fromRemote = input.workspaceStrategy.startFromOrigin === true;
        // A commit SHA names no branch to fetch, so the commit itself is fetched.
        const fetchesCommit =
          fromRemote &&
          projectIsRepository &&
          isCommitSha(input.workspaceStrategy.baseRef) &&
          !(yield* git
            .hasCommit({ cwd: project.workspaceRoot, refName: input.workspaceStrategy.baseRef })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId))));
        const remote =
          fromRemote && projectIsRepository && !isCommitSha(input.workspaceStrategy.baseRef)
            ? yield* git
                .resolveWorktreeBaseRemote({
                  cwd: project.workspaceRoot,
                  refName: input.workspaceStrategy.baseRef,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            : null;
        const shouldFetch = fetchesCommit || remote !== null;
        yield* setupTracker.stageStatus(threadId, "fetch", shouldFetch ? "running" : "skipped");
        if (fetchesCommit) {
          const refusal = yield* fetchCommitFromRemotes(
            project.workspaceRoot,
            input.workspaceStrategy.baseRef,
            input.workspaceStrategy.preferredRemote,
          ).pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          if (refusal !== undefined)
            return yield* mapError(
              input,
              "provision-worktree",
              threadId,
            )(
              new ThreadLaunchBaseRefError({
                projectId: project.id,
                projectTitle: project.title,
                workspaceRoot: project.workspaceRoot,
                baseRef: input.workspaceStrategy.baseRef,
                ...refusal,
              }),
            );
        }
        let fetchedBase = fetchesCommit;
        if (remote !== null) {
          const remoteBase = yield* git
            .fetchWorktreeBaseCommit({
              cwd: project.workspaceRoot,
              refName: input.workspaceStrategy.baseRef,
              remote,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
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
          pinnedCommit !== undefined
            ? projectIsRepository &&
              (yield* resolveExactWorktreeCommit(git, project.workspaceRoot, pinnedCommit))
            : !projectIsRepository ||
              fetchedBase ||
              startRef.startsWith(":") ||
              (yield* git
                .hasCommit({
                  cwd: project.workspaceRoot,
                  // `git worktree add` reads `-` as the previous checkout.
                  refName: startRef === "-" ? "@{-1}" : startRef,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId))));
        if (pinnedCommit !== undefined && !recordedBaseResolves) {
          return yield* mapError(
            input,
            "provision-worktree",
            threadId,
          )(`The target repository no longer contains worktree commit ${pinnedCommit}.`);
        }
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
        yield* setupTracker.stageStatus(threadId, "checkout", "running");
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
                  { progress },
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
                          lookup: "checkout",
                          remoteNames: [],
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
                  projectStart: { refName: startRef, baseRefName },
                  baseBranch:
                    input.workspaceStrategy.siblingBaseRef ?? input.workspaceStrategy.baseRef,
                  startFromOrigin: input.workspaceStrategy.startFromOrigin === true,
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
                  Effect.map((created) => ({
                    path: created.taskFolder.projectPath,
                    refName: created.branch,
                  })),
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
        yield* setupTracker.stageStatus(threadId, "checkout", "done");
        if (input.initialMessage?.scheduledTaskId !== undefined) {
          yield* journal.record({
            taskId: input.initialMessage.scheduledTaskId,
            threadId,
            milestone: "worktree_prepared",
          });
        }
      }

      const verifyPinnedCheckout = Effect.gen(function* () {
        if (pinnedCommit === undefined || worktreePath === null) return;
        const actual = yield* git
          .resolveCommit({ cwd: worktreePath, revision: "HEAD" })
          .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
        if (actual.commitSha !== pinnedCommit) {
          return yield* mapError(
            input,
            "provision-worktree",
            threadId,
          )(`The delegated checkout is at ${actual.commitSha}, expected ${pinnedCommit}.`);
        }
      });
      yield* verifyPinnedCheckout;
      // Do not rewrite reused worktrees; that could undo the original branch rename.
      if (reused === undefined) {
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${input.commandId}:workspace`),
            threadId,
            branch,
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
        worktreePath !== null &&
        branch !== null &&
        initialMessage !== undefined &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
      ) {
        const oldBranch = branch;
        const worktreeCwd = worktreePath;
        const generatedName =
          branchName === null
            ? generateBranchNameFor(worktreeCwd, initialMessage)
            : Fiber.join(branchName);
        branchRename = yield* generatedName.pipe(
          Effect.flatMap(({ branch: newBranch, exactName }) =>
            Effect.suspend(
              (): Effect.Effect<
                { readonly branch: string },
                GitManagerServiceError | TaskFolderError
              > =>
                createdTaskFolder === null
                  ? git.renameBranch({
                      cwd: worktreeCwd,
                      oldBranch,
                      newBranch,
                      ...(exactName ? { exactName: true } : {}),
                    })
                  : taskFolders.renameBranch({
                      root: createdTaskFolder,
                      oldBranch,
                      newBranch,
                      ...(exactName ? { exactName: true } : {}),
                    }),
            ).pipe(
              // A cancel must see the renamed branch, or its cleanup deletes the old name.
              Effect.tap((renamed) =>
                Effect.sync(() => {
                  createdBranch = renamed.branch;
                }),
              ),
              Effect.uninterruptible,
            ),
          ),
          Effect.flatMap((renamed) =>
            Effect.gen(function* () {
              yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`${input.commandId}:branch-rename`),
                  threadId,
                  branch: renamed.branch,
                  worktreePath: worktreeCwd,
                  expectedBranch: oldBranch,
                  expectedWorktreePath: worktreeCwd,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Parent thread worktree branch update failed", {
                      threadId,
                      cause,
                    }),
                  ),
                );
              // Update parents first so children inherit names; reread each pass for newly updated descendants.
              const visited = new Set([threadId]);
              while (true) {
                const snapshot = yield* threads.getShellSnapshot({ worktreePath: worktreeCwd });
                const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
                  (thread) => !visited.has(thread.id) && thread.branch === oldBranch,
                );
                if (sharing.length === 0) break;
                for (const thread of sharing) {
                  visited.add(thread.id);
                  yield* threads
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`${input.commandId}:branch-rename:${thread.id}`),
                      threadId: thread.id,
                      branch: renamed.branch,
                      expectedBranch: oldBranch,
                      expectedWorktreePath: worktreeCwd,
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Shared thread worktree branch update failed", {
                          threadId: thread.id,
                          cause,
                        }),
                      ),
                    );
                }
              }
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Thread worktree branch rename failed", {
              commandId: input.commandId,
              threadId,
              oldBranch,
              cause,
            }).pipe(
              Effect.andThen(
                runId === null || Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : recordBranchRenameFailure(threadId, runId, oldBranch, cause),
              ),
            ),
          ),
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
      // `git branch -m` deletes the old ref before it repoints HEAD, so Git in the checkout fails
      // meanwhile. The setup script and the agent start on the name the thread will show.
      if (branchRename !== null) yield* Fiber.join(branchRename);
      // The saved setup script is the project's code too.
      const skipSetupScript =
        worktreePath === null || (yield* projectCommandsNow) === "agent-below-full-access";
      if (skipSetupScript) yield* setupTracker.stageStatus(threadId, "setup-script", "skipped");
      const setup =
        skipSetupScript || worktreePath === null
          ? null
          : yield* WorktreeSetupTracker.runTrackedSetupScript(
              setupTracker,
              setupScripts,
              {
                threadId,
                projectId: input.projectId,
                projectCwd: project.workspaceRoot,
                worktreePath,
                project: {
                  id: project.id,
                  workspaceRoot: project.workspaceRoot,
                  scripts: project.scripts,
                },
              },
              tracked,
            ).pipe(Effect.mapError(mapError(input, "run-setup-script", threadId)));

      let awaitAsyncSetup = Effect.void;
      const setupError = mapError(input, "run-setup-script", threadId);
      const completion = setup?.completion;
      if (setup) setupTerminalId = setup.terminalId;
      const requireSuccessfulSetup = (exitCode: number | null) =>
        exitCode === 0
          ? Effect.void
          : Effect.fail(setupError(`Setup script exited with ${exitCode ?? "no exit code"}.`));
      if (waitForPinnedSetup && worktreePath !== null) {
        const markerDir = path.join(worktreePath, ".t3");
        const running = path.join(markerDir, setupMarkers.running);
        const readPid = Effect.tryPromise({
          try: () => readSetupPid(markerDir, running),
          catch: setupError,
        }).pipe(
          Effect.tapError(({ cause }) =>
            Effect.logWarning("Could not read the worktree setup marker", {
              threadId,
              running,
              cause,
            }),
          ),
        );
        // Joining the observer can time out independently of the action it observes.
        const recording =
          completion === undefined ? null : yield* completion.pipe(Effect.forkIn(preparationScope));
        if (recording !== null) stopSetupObserver = Fiber.interrupt(recording);
        const expired = yield* Effect.gen(function* () {
          if (recording !== null) {
            const { exitCode } = yield* Fiber.join(recording);
            yield* requireSuccessfulSetup(exitCode);
          }
          let pid = yield* readPid;
          while (pid !== null && isProcessAlive(pid)) {
            yield* Effect.sleep("250 millis");
            pid = yield* readPid;
          }
          if (
            (yield* fileSystem
              .exists(path.join(markerDir, setupMarkers.failed))
              .pipe(Effect.mapError(setupError))) ||
            (pid !== null &&
              !(yield* fileSystem
                .exists(path.join(markerDir, setupMarkers.done))
                .pipe(Effect.mapError(setupError))))
          ) {
            return yield* setupError(
              "Worktree setup failed. Check Worktree setup before retrying.",
            );
          }
        }).pipe(Effect.raceFirst(setupDeadline(setup?.lastOutputNanos ?? Effect.succeed(null))));
        if (expired !== undefined) {
          stopSetupObserver = Effect.void;
          return yield* setupError(
            `Worktree setup timed out after ${expired}. The wait stopped. Check Worktree setup before retrying.`,
          );
        }
      } else if (completion !== undefined) {
        if (setup?.async) {
          const recording = yield* completion.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : setupTracker.stageStatus(
                    threadId,
                    "setup-script",
                    "failed",
                    failureDetail(Cause.squash(cause)),
                  ),
            ),
            Effect.forkChild,
          );
          stopSetupObserver = Fiber.interrupt(recording);
          awaitAsyncSetup = Fiber.join(recording);
        } else {
          const { exitCode } = yield* completion;
          yield* requireSuccessfulSetup(exitCode);
        }
      }
      yield* verifyPinnedCheckout;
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
          // The launch's outcome is the setup's too: closing the setup terminal below ends the
          // script without an exit code, which its observer would otherwise record as failed.
          yield* stopSetupObserver;
          // Not yet handed to a rename, so nothing will use the name.
          if (branchRename === null) yield* stopBranchName;
          yield* setupTracker.finish(
            threadId,
            cancelled ? "cancelled" : "failed",
            cancelled ? null : failureDetail(Cause.squash(cause)),
          );
          if (cancelled && setupTerminalId)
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
        class: lostConnection(cause) ? "transport_error" : "validation_error",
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

  const preparationKey = (commandId: CommandId, runId: RunId | null): string => runId ?? commandId;

  // A retry takes over: the run only failed once its earlier attempt stopped, though that
  // attempt may not have released yet.
  const reservePreparation = (
    commandId: CommandId,
    runId: RunId | null,
    takeOver: boolean = false,
  ) =>
    Ref.modify(scheduledLaunches, (scheduled) => {
      const key = preparationKey(commandId, runId);
      if (!takeOver && scheduled.has(key)) return [false, scheduled] as const;
      const next = new Map(scheduled);
      next.set(key, commandId);
      return [true, next] as const;
    });

  const releasePreparation = (commandId: CommandId, runId: RunId | null) =>
    Ref.update(scheduledLaunches, (scheduled) => {
      const key = preparationKey(commandId, runId);
      if (scheduled.get(key) !== commandId) return scheduled;
      const next = new Map(scheduled);
      next.delete(key);
      return next;
    });

  const schedulePreparation = Effect.fn("ThreadLaunchService.schedulePreparation")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
  ) {
    const preparation = Effect.gen(function* () {
      const prepare = Effect.acquireUseRelease(
        input.workspaceStrategy.type === "worktree"
          ? setupTracker.holdWorkspace(threadId)
          : Effect.succeed(Effect.void),
        (release) => prepareInBackground(input, threadId, runId, release),
        (release) => release,
      );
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
              (stored.event.payload.status === "interrupted" ||
                stored.event.payload.status === "cancelled"),
          ),
          Stream.runHead,
          Effect.flatMap((event) => (Option.isSome(event) ? Effect.interrupt : Effect.never)),
        );
      yield* Effect.raceFirst(prepare, interruption);
    });
    yield* preparation.pipe(
      Effect.onError((cause) =>
        failPreparedRun(
          input,
          threadId,
          runId,
          Cause.hasInterruptsOnly(cause) ? "Worktree setup cancelled." : Cause.squash(cause),
        ),
      ),
      Effect.ignoreCause,
      Effect.ensuring(releasePreparation(input.commandId, runId)),
      Effect.forkIn(preparationScope),
    );
  });

  const launch: ThreadLaunchService["Service"]["launch"] = Effect.fn("ThreadLaunchService.launch")(
    function* (request) {
      const requestedAtMs = request.requestedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      const scratchWorktree =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId));
      if (
        scratchWorktree &&
        request.workspaceStrategy.type === "worktree" &&
        request.workspaceStrategy.exactCommit
      ) {
        return yield* mapError(
          request,
          "resolve-project",
        )("An exact worktree commit requires a Git project.");
      }
      const input: ThreadLaunchInput = scratchWorktree
        ? { ...request, workspaceStrategy: { type: "root" } }
        : request;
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
      if (input.modelSelection.quotaAwareAuto !== true)
        yield* threads.assertProviderInstanceEnabled({
          projectId: input.projectId,
          commandId: input.commandId,
          instanceId: input.modelSelection.instanceId,
          background:
            input.createdBy === "agent" ||
            input.initialMessage?.scheduledTaskId !== undefined ||
            input.delegatedFrom !== undefined,
        });
      return yield* Effect.gen(function* () {
        // Recover ids from accepted launch receipts before allocating; retries have no client id and new ids collide with receipts.
        const reusableLaunchReceipt =
          input.threadId === undefined &&
          Option.isSome(launchReceipt) &&
          launchReceipt.value.status === "accepted" &&
          launchReceipt.value.commandType === "thread.create"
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
          input.workspaceStrategy.type === "root" && Option.isNone(launchReceipt)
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
                ...(input.initialMessage.demandId === undefined
                  ? {}
                  : { demandId: input.initialMessage.demandId }),
                ...(input.initialMessage.scheduledTaskId === undefined
                  ? {}
                  : {
                      scheduledTaskId: input.initialMessage.scheduledTaskId,
                      launchAlreadyRouted: true as const,
                    }),
                ...(input.initialMessage.crossProviderFailoverFrom === undefined
                  ? {}
                  : { crossProviderFailoverFrom: input.initialMessage.crossProviderFailoverFrom }),
                ...(input.initialMessage.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: input.initialMessage.senderThreadId }),
                ...(input.initialMessage.routingConstraints === undefined
                  ? {}
                  : { routingConstraints: input.initialMessage.routingConstraints }),
                attachments: input.initialMessage.attachments,
                ...(input.initialMessage.context ? { context: input.initialMessage.context } : {}),
                ...(input.initialMessage.outputSchema === undefined
                  ? {}
                  : { outputSchema: input.initialMessage.outputSchema }),
                ...(input.generateTitle === true ? { titleSeed: input.title } : {}),
              };
        const claimDispatch =
          input.reuseExistingThread === true
            ? threads.dispatch({
                type: "thread.metadata.update",
                commandId: input.commandId,
                threadId: candidateThreadId,
                expectedEmpty: true,
              })
            : threads.dispatch(
                {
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
                  ...(input.importedNativeThread === undefined
                    ? {}
                    : { importedNativeThread: input.importedNativeThread }),
                  ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
                  ...(input.folder === undefined ? {} : { folder: input.folder }),
                  ...(input.tags === undefined || input.tags.length === 0
                    ? {}
                    : { tags: input.tags }),
                  ...(input.delegatedFrom === undefined
                    ? {}
                    : { delegatedFrom: input.delegatedFrom }),
                  ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
                  ...(input.launchedFrom === undefined ? {} : { launchedFrom: input.launchedFrom }),
                  ...(input.repoCapBypass === undefined
                    ? {}
                    : { repoCapBypass: input.repoCapBypass }),
                  ...threadWork(input),
                  ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
                  createdBy: input.createdBy,
                  creationSource: input.creationSource,
                  ...(initialMessage === undefined
                    ? {}
                    : { initialMessage: { ...initialMessage, workspaceStrategy } }),
                },
                undefined,
                requestedAtMs,
              );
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
        if (input.onMilestone) yield* input.onMilestone("chat_created", threadId);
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
          // A new thread's claim carries its first message. A reused thread or a replayed claim
          // that carried none takes it in a command of its own.
          let accepted = claimed;
          if (!claimed.storedEvents.some((stored) => stored.event.type === "run.created")) {
            const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
            const messageReceipt = yield* readReceipt(input, messageCommandId);
            messageWasAlreadyAccepted = Option.isSome(messageReceipt);
            accepted = yield* threads
              .dispatch(
                {
                  ...initialMessage,
                  type: "message.dispatch",
                  commandId: messageCommandId,
                  threadId,
                  modelSelection: input.modelSelection,
                  dispatchMode: { type: "defer_start", workspaceStrategy },
                  createdBy: input.createdBy,
                  creationSource: input.creationSource,
                },
                undefined,
                requestedAtMs,
              )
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
          if (input.onMilestone) yield* input.onMilestone("prompt_sent", threadId);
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
        const current =
          runId === null
            ? null
            : yield* threads
                .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
                .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        const preparingRun = current?.runs.find((run) => run.id === runId);
        // A run an automatic retry gave to the memory admission prepares once it is admitted.
        const shouldSchedule =
          runId === null
            ? Option.isNone(launchReceipt)
            : preparingRun?.status === "preparing" && preparingRun.memoryAdmission === undefined;
        if (shouldSchedule && preparingRun?.workspacePreparation !== undefined) {
          // The run's own preparation, so a replay reuses a checkout an earlier attempt bound.
          yield* startRunPreparation({
            commandId: input.commandId,
            threadId,
            runId: preparingRun.id,
          }).pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        } else if (shouldSchedule && (yield* reservePreparation(input.commandId, runId))) {
          yield* Effect.gen(function* () {
            const preparationStillRequired =
              runId === null
                ? true
                : yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
                    Effect.map((latest) =>
                      latest.runs.some((run) => run.id === runId && run.status === "preparing"),
                    ),
                    Effect.mapError(mapError(input, "update-thread", threadId)),
                  );
            if (!preparationStillRequired) return yield* releasePreparation(input.commandId, runId);
            const boundWorktreePath = current?.thread.worktreePath ?? null;
            const preparationStrategy: ThreadLaunchWorkspaceStrategy =
              Option.isSome(launchReceipt) &&
              workspaceStrategy.type === "root" &&
              boundWorktreePath !== null
                ? {
                    type: "existing_worktree",
                    worktreePath: boundWorktreePath,
                    branch: workspaceStrategy.branch,
                  }
                : workspaceStrategy;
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
            yield* schedulePreparation(
              {
                ...preparation,
                ...askedBy,
                delegated: isDelegatedAppThread(committedThread),
                workspaceStrategy: preparationStrategy,
                ...(committedThread.linkOrigin === undefined
                  ? {}
                  : { linkOrigin: committedThread.linkOrigin }),
              },
              threadId,
              runId,
            );
          }).pipe(Effect.onError(() => releasePreparation(input.commandId, runId)));
        }
        const projection = yield* threads
          .getThreadProjection(threadId)
          .pipe(Effect.mapError(mapError(input, "create-thread", threadId)));

        return {
          threadId,
          projection,
          // An attempt that failed after claiming the thread recorded nothing, so
          // only a repeat of the final write counts as resumed.
          resumed:
            input.initialMessage === undefined
              ? Option.isSome(launchReceipt) || claimed.replayed === true
              : messageWasAlreadyAccepted,
          ...(messageSequence === undefined ? {} : { sequence: messageSequence }),
        };
      });
    },
    // The message commits a preparing run that only this call schedules, so a
    // caller that goes away must not stop the launch between the two.
    Effect.uninterruptible,
  );

  const startRunPreparation = Effect.fn("ThreadLaunchService.startRunPreparation")(function* (
    input: ThreadLaunchPreparationInput,
    takesOver: (run: OrchestrationV2ThreadProjection["runs"][number]) => boolean = () => false,
  ) {
    const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"], {
      runIds: [input.runId],
    });
    const run = runs.find((candidate) => candidate.id === input.runId);
    const workspacePreparation = run?.workspacePreparation;
    // A run waiting for memory prepares once its turn comes, through its workspace.prepare effect.
    if (
      run?.status !== "preparing" ||
      workspacePreparation === undefined ||
      orchestrationV2RunAwaitsMemory(run)
    )
      return;
    if (!(yield* reservePreparation(input.commandId, run.id, takesOver(run)))) return;
    yield* scheduleRunPreparation(input, thread, run, workspacePreparation).pipe(
      Effect.onError(() => releasePreparation(input.commandId, run.id)),
    );
  });

  const prepareRunOrFail = Effect.fn("ThreadLaunchService.prepareRunOrFail")(function* (
    input: ThreadLaunchPreparationInput,
    takesOver: (run: OrchestrationV2ThreadProjection["runs"][number]) => boolean,
  ) {
    const scheduled = yield* startRunPreparation(input, takesOver).pipe(Effect.exit);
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

  // An admitted run's start prepares it like a retry: the automatic retry that held it came
  // after its earlier attempt failed, and that attempt may not have released yet.
  const prepareRun: ThreadLaunchService["Service"]["prepareRun"] = Effect.fn(
    "ThreadLaunchService.prepareRun",
  )((input) => prepareRunOrFail(input, (run) => run.memoryAdmission?.admittedAt !== undefined));

  const retryPreparation: ThreadLaunchService["Service"]["retryPreparation"] = Effect.fn(
    "ThreadLaunchService.retryPreparation",
  )(function* (input) {
    const dispatched = yield* threads.dispatch({
      type: "prepared-run.retry",
      ...(input.automatic === undefined ? {} : { automatic: input.automatic }),
      commandId: input.commandId,
      threadId: input.threadId,
      runId: input.runId,
    });
    // An automatic retry waits for memory; its admission starts the preparation.
    if (input.automatic !== true) yield* prepareRunOrFail(input, () => true);
    return dispatched;
  });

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
            reusedWorktree: {
              baseRef: workspacePreparation.baseRef,
              ...(workspacePreparation.exactCommit ? { exactCommit: true as const } : {}),
            },
          }
        : null;
    return yield* schedulePreparation(
      {
        commandId: input.commandId,
        projectId: thread.projectId,
        workspaceStrategy: reuse?.strategy ?? workspacePreparation,
        delegated: isDelegatedAppThread(thread),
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

  return ThreadLaunchService.of({
    launch,
    checkWorktreeBase,
    isNonGitProject,
    hasTaskFolder: Effect.fn("ThreadLaunchService.hasTaskFolder")(function* (projectId: ProjectId) {
      if (yield* managedFolders.isScratchProject(projectId)) return false;
      return (yield* taskFolders.plan({ projectId })) !== null;
    }),
    retryPreparation,
    prepareRun,
  });
});

export const layer = Layer.effect(ThreadLaunchService, make);
