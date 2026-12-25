import {
  CommandId,
  GitRefName,
  MessageId,
  ThreadId,
  ProjectId,
  type EnvironmentId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  linkOriginIsFenced,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PLACEMENT_INSTANCE_ID } from "@t3tools/contracts/placement";
import type { Project as ProjectRecord } from "@t3tools/contracts/project";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import type * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import { runOutcome } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as DelegatedWork from "../../../peer/handoff/DelegatedWork.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import { resolveTarget } from "../../../pullRequest/pullRequestTarget.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { launchProfileId, launchSelection } from "../../../placement/placementLaunch.ts";
import { resolvePlacementPick } from "../../../placement/placementPick.ts";
import {
  placementProfileChoices,
  placementProfileOfTags,
  placementTag,
  resolvePlacementProfileId,
  sameEntry,
} from "@t3tools/shared/placement";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as ServerConfig from "../../../config.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { isPlacementProfilePick } from "@t3tools/shared/serverSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { taskNeedsMac } from "@t3tools/shared/loadBalancing";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as SpawnGroup from "../../spawnGroup.ts";
import {
  launchCommandId,
  loadCaller,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { ThreadToolkit } from "../thread/tools.ts";
import { type ProjectListRow, ProjectToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => null));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if (requested !== null && (yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t3.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${T3_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT3ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
      autoPull: resolved.settings.defaultAutoPull,
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

/** Clients outside a thread keep the full row: the CLI and linked environments can run an older version. */
const agentProjectRow = ({
  id,
  title,
  workspaceRoot,
  repositoryIdentity,
  trackedFolders,
  pinnedAt,
  archivedAt,
}: ProjectListRow): ProjectListRow => ({
  id,
  title,
  workspaceRoot,
  ...(repositoryIdentity == null
    ? {}
    : { repositoryIdentity: { canonicalKey: repositoryIdentity.canonicalKey } }),
  ...(trackedFolders === undefined || trackedFolders.length === 0 ? {} : { trackedFolders }),
  ...(pinnedAt == null ? {} : { pinnedAt }),
  ...(archivedAt == null ? {} : { archivedAt }),
});

/** The id of the profile a launch names by id or label. */
const resolveRequestedProfile = Effect.fn("mcp.resolveRequestedProfile")(function* (
  settings: ServerSettingsValue,
  input: {
    readonly placementProfile?: string | undefined;
    readonly modelSelection?: ModelSelection | undefined;
  },
) {
  const requested = input.placementProfile;
  if (requested === undefined || requested === "") return requested;
  if (input.modelSelection !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Pass `placementProfile` or `modelSelection`, not both: a profile picks the model, a selection pins one.",
    });
  }
  const resolved = resolvePlacementProfileId(settings.placementProfiles, requested);
  if (resolved !== null) return resolved;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `No placement profile "${requested}". Pass one of: ${placementProfileChoices(settings.placementProfiles)}.`,
  });
});

const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * For `notifyOnCompletion`: sends one message to the caller once the launch's first run and the
 * work it delegated end. Best effort and detached from the tool call: a restart, a lost link or
 * any error drops it. Stable ids make a launch retry's second notice a replay.
 */
const notifyWhenLaunchEnds = Effect.fn("mcp.notifyWhenLaunchEnds")(
  function* (
    launched: {
      readonly callerId: ThreadId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly link: string | undefined;
    },
    environmentId?: EnvironmentId,
  ) {
    const { scope, threads } = yield* loadCaller();
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    const wait = { threadId: launched.threadId, runId: launched.runId };
    const status =
      environmentId === undefined
        ? yield* threads
            .waitForThread({
              ...wait,
              projectId: launched.projectId,
              timeoutMs: NOTICE_WAIT_MS,
              untilDelegatedWorkSettled: true,
            })
            .pipe(
              Effect.map((result) => {
                const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
                return run == null ? undefined : runOutcome(run);
              }),
            )
        : Option.isNone(forwarding)
          ? undefined
          : yield* forwarding.value
              .waitForThread(scope, environmentId, {
                ...wait,
                timeoutMs: 45_000,
                untilDelegatedWorkSettled: true,
              })
              .pipe(
                Effect.repeat({
                  while: (result) => result.timedOut,
                  schedule: Schedule.spaced("1 second"),
                }),
                Effect.timeoutOption(NOTICE_WAIT_MS),
                Effect.map(
                  Option.match({
                    onNone: () => undefined,
                    onSome: (result) => result.resultRun?.status ?? result.status,
                  }),
                ),
              );
    // An archived or deleted caller is not woken; loadCaller refuses a deleted one.
    const { caller } = yield* loadCaller();
    if (status === undefined || caller === undefined || caller.archivedAt !== null) return;
    const key = `${environmentId ?? "here"}:${launched.threadId}:${launched.runId}`;
    const where = environmentId === undefined ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: launched.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${launched.link ?? launched.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${launched.threadId}${where}.`,
      notification: {
        source: { kind: "system", launchedThreadId: launched.threadId },
        threads: [
          {
            threadId: launched.threadId,
            ...(environmentId === undefined ? {} : { environmentId }),
          },
        ],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  },
  (effect) => effect.pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
);

type LaunchInput = Omit<
  Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>,
  "environmentId"
>;
type Launched = Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch>;

/** What this environment keeps of a thread launched in a linked one. */
const recordLaunchThere = Effect.fn("mcp.recordLaunchThere")(
  function* (input: LaunchInput, environmentId: EnvironmentId, launched: Launched) {
    const { scope, threads, caller } = yield* loadCaller();
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    if (input.notifyOnCompletion === true && caller !== undefined && launched.runId !== null)
      yield* notifyWhenLaunchEnds(
        {
          callerId: caller.id,
          threadId: launched.threadId,
          projectId: launched.projectId,
          runId: launched.runId,
          link: launched.link,
        },
        environmentId,
      );
    // A task or a workflow step there belongs to its run here, not to a group.
    if (
      caller === undefined ||
      Option.isNone(forwarding) ||
      input.delegatedFrom !== undefined ||
      input.workflowRun !== undefined
    )
      return launched;
    // The machine there refuses while its Thread groups is off, and an older one has no such tool.
    yield* SpawnGroup.groupSpawnedThread(
      scope,
      threads,
      caller.id,
      (group) =>
        forwarding.value.call(scope, ThreadToolkit.tools.t3_thread_group, environmentId, {
          threadId: launched.threadId,
          action: "group",
          group,
        }),
      `${environmentId}:${launched.threadId}`,
    );
    return launched;
  },
  (effect, _input, _environmentId, launched) => effect.pipe(Effect.orElseSucceed(() => launched)),
);

const launchesThread = McpToolAccess.startsThreads(
  (input: Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>) => input,
  (input, { runtimeMode, interactionMode, linkOrigin }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const context = yield* readCaller();
      const { caller } = context;
      if (input.reviewPullRequest !== undefined && !scope.capabilities.has("pull-requests")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "A review thread requires pull request access.",
        });
      }
      const reviewPullRequest =
        input.reviewPullRequest === undefined
          ? undefined
          : yield* resolveTarget({ url: input.reviewPullRequest }, undefined).pipe(
              Effect.tapError((cause) =>
                Effect.logDebug("Invalid review pull request URL", { cause }),
              ),
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Pass a recognized pull request URL in reviewPullRequest.",
                  }),
              ),
            );
      // A retry with the same key replays the first launch: the ids derive
      // from the caller and the key, and the launch service replays a
      // command it already accepted.
      const commandId =
        input.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      const attachments = input.attachments ?? [];
      if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Title generation requires a message or attachments. No thread was created.",
        });
      const schemaProblem =
        input.outputSchema === undefined
          ? null
          : outputRequestProblem(input.outputSchema, {
              text: input.message ?? "",
              attachments: input.attachments,
            });
      if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
        });
      if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A new thread accepts only pending attachment uploads.",
        });
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        });
      const projectId =
        input.scratch === true
          ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
              Effect.flatMap((folders) => folders.ensureScratchProject),
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            )).projectId
          : yield* resolveProjectId(context, input.projectId);
      // A retry of an accepted launch replays it: it keeps the model it started
      // with and skips the checks only a new launch needs, which the project
      // may no longer pass, such as a base branch deleted since.
      const launched =
        input.clientRequestId === undefined
          ? null
          : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      const launchedModel =
        launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
      const replaying = launchedModel !== undefined;
      if (launched !== null && replaying && launched.projectId !== projectId)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A launch retry must use the original project.",
        });
      const project =
        replaying && input.workspaceStrategy?.type !== "existing_worktree"
          ? undefined
          : yield* Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.getById(projectId)),
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "The project was not found.",
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
      let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
      if (project !== undefined && input.workspaceStrategy?.type === "existing_worktree") {
        workspaceStrategy = {
          ...input.workspaceStrategy,
          worktreePath: yield* projectWorktreePath(
            project.workspaceRoot,
            input.workspaceStrategy.worktreePath,
          ),
        };
      } else if (input.workspaceStrategy?.type === "worktree") {
        if (input.workspaceStrategy.baseRef !== undefined) {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef: input.workspaceStrategy.baseRef,
          };
        } else if (replaying) {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef: GitRefName.make("HEAD"),
          };
        } else if (project !== undefined) {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const remoteDefault = yield* git.resolvePrimaryRemoteName(project.workspaceRoot).pipe(
            Effect.flatMap((remoteName) =>
              git
                .resolveDefaultBranchName(project.workspaceRoot, remoteName)
                .pipe(
                  Effect.map((branch) =>
                    branch === null ? null : GitRefName.make(`${remoteName}/${branch}`),
                  ),
                ),
            ),
            Effect.orElseSucceed(() => null),
          );
          let baseRef: typeof GitRefName.Type;
          if (remoteDefault !== null) {
            baseRef = remoteDefault;
          } else {
            const fallback = yield* defaultWorktreeStrategy(project.workspaceRoot);
            baseRef = fallback?.type === "worktree" ? fallback.baseRef : GitRefName.make("HEAD");
          }
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef,
          };
        }
      } else {
        workspaceStrategy = input.workspaceStrategy;
      }
      const projectSettings =
        replaying || project === undefined
          ? undefined
          : yield* ServerSettings.ServerSettingsService.pipe(
              Effect.flatMap((settings) => settings.getSettings),
              Effect.mapError(unavailable),
              Effect.map(
                (settings) => resolveProjectSettings(settings, projectId, project).settings,
              ),
            );
      let validatedModelSelection = input.modelSelection;
      if (!replaying && input.modelSelection !== undefined) {
        const requestedSelection = input.modelSelection;
        const { instanceId, model } = requestedSelection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        // The thread runs in this folder, whose own provider config can add models and options.
        const cwd =
          workspaceStrategy?.type === "existing_worktree"
            ? workspaceStrategy.worktreePath
            : project?.workspaceRoot;
        const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
          providers: ReadonlyArray<ServerProvider>,
        ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
          const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
            (candidate) => candidate.instanceId === instanceId,
          );
          // Checked with the same provider snapshot that validates the options below.
          yield* refuseAgentModePick({
            callerRuntimeMode: context.limits.runtimeMode,
            picked: requestedSelection.options,
            descriptors: providerOptionDescriptors(provider),
            held:
              caller?.modelSelection.instanceId === instanceId
                ? caller.modelSelection.options
                : undefined,
          });
          if (provider === undefined) return requestedSelection;
          const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
            provider,
            model,
            requestedSelection.options,
          );
          if (optionCatalogModel === undefined) {
            yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
          }
          // A task delegated over a link takes this environment's saved options, as a local one does.
          const savedOptions =
            requestedSelection.options === undefined &&
            linkOrigin !== undefined &&
            input.delegatedFrom !== undefined &&
            projectSettings !== undefined
              ? OrchestrationMcp.savedModelOptions(projectSettings, provider, model)
              : undefined;
          if (savedOptions !== undefined) return { ...requestedSelection, options: savedOptions };
          const options = yield* OrchestrationMcp.validateModelOptions(
            provider,
            model,
            requestedSelection.options,
            optionCatalogModel,
          );
          return options === undefined || options === requestedSelection.options
            ? requestedSelection
            : { ...requestedSelection, options };
        });
        const checked = validateSelection(yield* registry.getProviders);
        validatedModelSelection = yield* cwd === undefined
          ? checked
          : checked.pipe(
              Effect.catchIf(
                (error) => error.code === "model_unavailable" || error.code === "invalid_request",
                () =>
                  Project.ProjectService.pipe(
                    Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                    Effect.flatMap((scanCwd) =>
                      registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                    ),
                    Effect.flatMap(validateSelection),
                  ),
              ),
            );
      }
      // An outside caller that names no workspace follows the new-threads-in-a-worktree
      // default, as the composer does.
      const requestedStrategy =
        workspaceStrategy === undefined &&
        caller === undefined &&
        project !== undefined &&
        projectSettings !== undefined &&
        (projectSettings.defaultThreadEnvMode ??
          (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
          ? yield* defaultWorktreeStrategy(project.workspaceRoot)
          : workspaceStrategy;
      // An omitted startFromOrigin follows the new-worktree setting, as the composer and
      // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
      const strategy =
        projectSettings !== undefined &&
        requestedStrategy?.type === "worktree" &&
        requestedStrategy.startFromOrigin === undefined
          ? {
              ...requestedStrategy,
              startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
            }
          : requestedStrategy;
      // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
      if (!replaying && strategy?.type === "worktree")
        yield* ThreadLaunch.ThreadLaunchService.pipe(
          Effect.flatMap((launches) =>
            launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
          ),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
              }),
          ),
        );
      // A caller outside a thread has nothing to inherit, so it starts with the
      // project's effective defaults, as the composer does. Its mode stays
      // within the ceiling it was approved with.
      const projectDefaults = caller === undefined ? projectSettings : undefined;
      const placementSettings = replaying
        ? null
        : yield* ServerSettings.ServerSettingsService.pipe(
            Effect.flatMap((settings) => settings.getSettings),
            Effect.mapError(unavailable),
          );
      const requestedProfile =
        placementSettings === null
          ? input.placementProfile
          : yield* resolveRequestedProfile(placementSettings, input);
      const placementProfileId =
        placementSettings === null
          ? null
          : launchProfileId({
              settings: placementSettings,
              requested: requestedProfile,
              parentProfile: placementProfileOfTags(caller?.tags),
              pinned: input.modelSelection !== undefined,
            });
      const placedSelection =
        placementProfileId === null || placementSettings === null
          ? null
          : yield* launchSelection({
              profileId: placementProfileId,
              settings: placementSettings,
              providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              projectId,
            });
      if (placementProfileId !== null && placedSelection === null) {
        return yield* new OrchestratorMcpFailure({
          code: "model_unavailable",
          message: `No account in the "${placementProfileId}" profile can run: each one is turned off or unavailable.`,
        });
      }
      const callerOptions = caller?.modelSelection.options ?? [];
      // On the caller's own account the profile's options go over the caller's, as for a subagent.
      const inheritedSelection =
        placedSelection !== null &&
        input.placementProfile === undefined &&
        caller !== undefined &&
        callerOptions.length > 0 &&
        sameEntry(placedSelection, caller.modelSelection)
          ? {
              ...placedSelection,
              options: [
                ...new Map(
                  [...callerOptions, ...(placedSelection.options ?? [])].map((option) => [
                    option.id,
                    option,
                  ]),
                ).values(),
              ],
            }
          : placedSelection;
      const modelSelection =
        launchedModel ??
        validatedModelSelection ??
        inheritedSelection ??
        caller?.modelSelection ??
        (projectDefaults
          ? resolveNewThreadModelSelection({
              defaultSelection: projectDefaults.defaultModelSelection,
              fallbackSelection: projectDefaults.fallbackModelSelection,
              providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              settings: projectDefaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection
          : null) ??
        undefined;
      if (modelSelection === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
        });
      let startedRuntimeMode =
        projectDefaults !== undefined && input.runtimeMode === undefined
          ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
              Effect.orElseSucceed(() => runtimeMode),
            )
          : runtimeMode;
      if (!replaying) {
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
          modelSelection,
          supportedRuntimeModes: providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          )?.supportedRuntimeModes,
        });
      }
      const placing = yield* Effect.serviceOption(RemoteDelegation.RemoteDelegation);
      // Auto's moves end the run whose end or output its caller waits for, and do not keep to Macs.
      const mayMoveOn =
        input.notifyOnCompletion !== true &&
        input.outputSchema === undefined &&
        !taskNeedsMac(input.message ?? "");
      let autoPlaced = input.autoPlaced === true && caller === undefined && mayMoveOn;
      if (
        Option.isSome(placing) &&
        !replaying &&
        caller !== undefined &&
        caller.toolOverrides === undefined &&
        scope.thread !== undefined &&
        linkOrigin === undefined &&
        !(yield* McpToolAccess.NamesThisEnvironment) &&
        project !== undefined &&
        strategy?.type === "worktree" &&
        strategy.startFromOrigin === true &&
        strategy.repositories === undefined &&
        input.message?.trim() &&
        attachments.length === 0 &&
        input.reviewPullRequest === undefined &&
        input.workflowRun === undefined &&
        (yield* ThreadLaunch.ThreadLaunchService.pipe(
          Effect.flatMap((launches) => launches.isSingleRepository(projectId)),
        ))
      ) {
        // Only a remote's branch is the same base on every machine.
        const base = yield* GitVcsDriver.GitVcsDriver.pipe(
          Effect.flatMap((git) =>
            git.resolveWorktreeBaseRemote({
              cwd: project.workspaceRoot,
              refName: strategy.baseRef,
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
        const placed =
          base === null
            ? null
            : yield* placing.value.launchOnLeastBusy(
                { ...scope, thread: scope.thread },
                {
                  ...input,
                  projectId,
                  message: input.message,
                  workspaceStrategy: {
                    ...strategy,
                    baseRef: GitRefName.make(`${base.remoteName}/${base.branchName}`),
                  },
                  modelSelection,
                  placementProfile: placementProfileId ?? undefined,
                  runtimeMode: startedRuntimeMode,
                  interactionMode,
                  autoPlaced: mayMoveOn || undefined,
                },
              );
        if (placed === "here") autoPlaced = mayMoveOn;
        else if (placed !== null) {
          return yield* recordLaunchThere(input, placed.environmentId, placed);
        }
      }
      const launchedFrom = McpInvocationContext.callerThread(scope);
      const result = yield* ThreadMessageIntake.launchThread({
        commandId,
        threadId,
        projectId,
        ...(reviewPullRequest === undefined ? {} : { reviewPullRequest }),
        title: firstLineTitle(input.title) ?? input.title,
        ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
        ...(input.generateTitle === true ? {} : { titleRenamed: true }),
        modelSelection,
        runtimeMode: startedRuntimeMode,
        interactionMode,
        // A worker gets its caller's tools as they are now; later changes stay with the caller.
        ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
        workspaceStrategy: strategy ?? { type: "root" },
        // A blank message is no message: clients that fill every optional field send "".
        ...(!input.message?.trim() && attachments.length === 0
          ? {}
          : {
              initialMessage: {
                messageId,
                ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                // A linked environment's agent has no thread here; the link names it.
                ...(caller === undefined && scope.client?.senderThread !== undefined
                  ? { linkedSender: scope.client.senderThread }
                  : {}),
                text: input.message ?? "",
                attachments,
                ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
              },
            }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(linkOrigin === undefined ? {} : { linkOrigin }),
        // Kept only alongside linkOrigin: thread.create drops it otherwise.
        ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
        ...(launchedFrom === undefined ? {} : { launchedFrom }),
        // A link's word for it, like `delegatedFrom`: nothing else may name a run.
        ...(linkOrigin === undefined || input.workflowRun === undefined
          ? {}
          : { workflowRun: input.workflowRun }),
        ...(autoPlaced ? { autoPlaced } : {}),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "AttachmentClaimError") {
            return new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            });
          }
          if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            });
          }
          // The administrator's ceiling refuses the mode; say so rather than "unavailable".
          if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.cause.message,
            });
          }
          return unavailable();
        }),
      );
      const thread = result.projection.thread;
      if (placementProfileId !== null) {
        yield* ThreadManagement.ThreadManagementService.pipe(
          Effect.flatMap((threads) =>
            threads.dispatch({
              type: "thread.tag.set",
              commandId: CommandId.make(`${commandId}:placement-tag`),
              threadId: thread.id,
              tag: placementTag(placementProfileId),
              tagged: true,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("placement.launch-tag-failed", { threadId: thread.id, cause }),
          ),
        );
      }
      const run = result.projection.runs.find((run) => run.userMessageId === messageId);
      // A retry leaves the thread's group to the user. One that raced the first call only
      // shows as resumed.
      if (caller !== undefined && !replaying && !result.resumed)
        yield* SpawnGroup.groupSpawnedThread(scope, context.threads, caller.id, (group) =>
          SpawnGroup.joinSpawnGroup(context.threads, thread.id, group),
        );
      const link = McpInvocationContext.threadLinkFor(scope, thread.id, thread.title);
      if (input.notifyOnCompletion === true && caller !== undefined && run !== undefined)
        yield* notifyWhenLaunchEnds({
          callerId: caller.id,
          threadId: thread.id,
          projectId: thread.projectId,
          runId: run.id,
          link,
        });
      return {
        threadId: thread.id,
        link,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      };
    }),
  // The launched thread carries the caller's link, if it has one.
  "stamped",
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: McpToolAccess.afterForwarding(launchesThread, recordLaunchThere),
  t3_thread_place: McpToolAccess.startsThreads(
    () => ({}),
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((service) => service.getSettings),
          Effect.mapError(unavailable),
        );
        const { projectId } = input;
        const project =
          projectId === undefined
            ? undefined
            : yield* (yield* access)
                .getById(projectId)
                .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
        if (projectId !== undefined && project === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        const defaults =
          project === undefined
            ? settings
            : resolveProjectSettings(settings, project.id, project).settings;
        const placementProfile = launchProfileId({
          settings,
          requested: yield* resolveRequestedProfile(settings, input),
          pinned: input.modelSelection !== undefined,
        });
        const modelSelection =
          input.modelSelection ??
          resolveNewThreadModelSelection({
            defaultSelection: defaults.defaultModelSelection,
            fallbackSelection: defaults.fallbackModelSelection,
            providers: yield* ProviderRegistry.ProviderRegistry.pipe(
              Effect.flatMap((registry) => registry.getProviders),
            ),
            settings: defaults,
            projectId: projectId ?? null,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          }).selection;
        const placing = yield* Effect.serviceOption(RemoteDelegation.RemoteDelegation);
        // A profile picked as the model is no provider another machine could be asked about.
        const profile =
          placementProfile ??
          (modelSelection !== null && isPlacementProfilePick(settings, modelSelection)
            ? modelSelection.model
            : null);
        const runs =
          profile !== null
            ? { placementProfile: profile }
            : modelSelection === null
              ? null
              : { modelSelection };
        const placed =
          Option.isNone(placing) || runs === null
            ? null
            : yield* placing.value.placeForClient(scope, {
                projectId,
                message: input.message,
                runs,
              });
        return {
          environmentId: scope.environmentId,
          ...(projectId === undefined ? {} : { projectId }),
          ...placed,
          ...runs,
          autoPlaced: placed !== null,
        };
      }),
    { refused: "pick a machine for a thread" },
  ),
  t3_thread_import: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        // The receiving half of a move, which only arrives over a link.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment moving a thread here can import one.",
          });
        if (input.messages.some((message) => Option.isNone(DateTime.make(message.createdAt))))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Every message needs a createdAt that is a date.",
          });
        const handoffs = yield* HandoffImport.HandoffImport;
        const uploadOwner = McpInvocationContext.pendingUploadOwner(scope);
        const fenced = linkOrigin !== undefined && linkOriginIsFenced(linkOrigin);
        const { projectId, workspace: scratch } = yield* handoffs.destination(
          input,
          uploadOwner,
          fenced,
        );
        const projects = yield* access;
        const project = yield* projects
          .getById(projectId)
          .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
        if (project === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        if (input.subagentBranches?.length && input.bundle === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Subagent branches require a Git bundle.",
          });
        if (input.worktreePath !== undefined && input.bundle !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A bundle lands in a new worktree; omit worktreePath.",
          });
        const worktreePath =
          input.worktreePath === undefined
            ? undefined
            : yield* projectWorktreePath(project.workspaceRoot, input.worktreePath);
        const cwd = worktreePath ?? project.workspaceRoot;
        // Its profile there, matched here by id, else by label, picks the account it lands on.
        const profiles =
          input.placementProfile === undefined
            ? undefined
            : (yield* ServerSettings.ServerSettingsService.pipe(
                Effect.flatMap((settings) => settings.getSettings),
                Effect.orElseSucceed(() => null),
              ))?.placementProfiles;
        const profileId =
          input.placementProfile === undefined || profiles === undefined
            ? null
            : profiles[input.placementProfile.id] !== undefined
              ? input.placementProfile.id
              : resolvePlacementProfileId(profiles, input.placementProfile.label);
        const placed =
          profileId === null
            ? null
            : yield* resolvePlacementPick({
                selection: { instanceId: PLACEMENT_INSTANCE_ID, model: profileId },
                projectId,
                current: input.modelSelection,
              });
        const modelSelection = placed?.selection ?? input.modelSelection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const { instanceId, options } = modelSelection;
        let providers = yield* registry.getProviders;
        const workspaceSnapshot = providers
          .find((candidate) => candidate.instanceId === instanceId)
          ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        if (runtimeMode !== "full-access" && options?.length && workspaceSnapshot === undefined) {
          const scanCwd = yield* projects.workspaceScanDirectory(cwd);
          providers = yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd });
        }
        const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          // The profile's own options are the user's, not a pick from there.
          picked: modelSelection === input.modelSelection ? modelSelection.options : undefined,
          descriptors: providerOptionDescriptors(provider),
          held: undefined,
        });
        // A mode this provider does not offer steps down, so the thread shows what it runs in.
        const offeredMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
          modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
        const imports = yield* ThreadImportService.ThreadImportService;
        const claimContext = yield* Effect.context<
          ServerConfig.ServerConfig | FileSystem.FileSystem | DocumentText.DocumentText
        >();
        const bundle = input.bundle;
        const workspace =
          bundle === undefined
            ? scratch
            : () =>
                handoffs.applyBundle({
                  projectId,
                  repoRoot: project.workspaceRoot,
                  handoffId: input.source.handoffId,
                  fenced,
                  bundle,
                  subagentBranches: input.subagentBranches,
                  uploadOwner,
                });
        // A moved thread keeps its group only where Thread groups is on.
        const { group, scratch: _scratch, placementProfile: _placementProfile, ...moved } = input;
        return yield* imports
          .importThread({
            ...moved,
            modelSelection,
            ...(placed === null ? {} : { placementProfileId: placed.profileId }),
            projectId,
            ...(scope.threadGroups === true && group !== undefined ? { group } : {}),
            ...(worktreePath === undefined ? {} : { worktreePath }),
            runtimeMode: offeredMode,
            interactionMode,
            linkOrigin,
            ...(workspace === undefined ? {} : { workspace }),
            attachments: {
              claim: (threadId, attachments) =>
                Claims.claimPendingAttachments({ threadId, attachments }).pipe(
                  Effect.provideContext(claimContext),
                ),
              release: (claimedPaths) =>
                Claims.releaseClaimedAttachments(claimedPaths).pipe(
                  Effect.provideContext(claimContext),
                ),
            },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  // Only workspace preparation runs after the locked lookup found no imported thread.
                  code:
                    error._tag === "OrchestratorMcpFailure"
                      ? "thread_not_found"
                      : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
      }),
    // A moved thread carries the link that moved it, like a launch.
    "stamped",
  ),
  t3_delegated_work: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const invalid = (message: string) =>
          new OrchestratorMcpFailure({ code: "invalid_request", message });
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment carries its subagents' work this way.",
          });
        const uploadOwner = McpInvocationContext.pendingUploadOwner(scope);
        const work = yield* DelegatedWork.DelegatedWork;
        const { action, projectId, workId, bundle, files, threadId, runId } = input;
        if (action === "collect") {
          if (threadId === undefined || runId === undefined)
            return yield* invalid("Pass threadId and runId.");
          return { work: yield* work.offer({ threadId, runId, workId, uploadOwner }) };
        }
        if (projectId === undefined) return yield* invalid("Pass projectId.");
        const linkOrigin = callerLinkOrigin(yield* loadCaller());
        if (action === "discard") {
          yield* work.discard({ projectId, workId });
          return {};
        }
        if (bundle === undefined) return yield* invalid("Pass bundle.");
        return yield* work.prepare({
          projectId,
          workId,
          bundle,
          files,
          uploadOwner,
          fenced: linkOrigin === undefined || linkOriginIsFenced(linkOrigin),
        });
      }),
  ),
  t3_project_list: McpToolAccess.afterForwarding(
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projects = yield* access;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // Identities are resolved: linked environments find this side's project by repository.
        const page = yield* projects
          .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
          .pipe(Effect.mapError(unavailable));
        if (scope.thread !== undefined)
          return { ...page, projects: page.projects.map(agentProjectRow) };
        return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) =>
        scope.thread === undefined
          ? listed
          : { ...listed, projects: listed.projects.map(agentProjectRow) },
      ),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t3_project_create: McpToolAccess.writesEnvironment(
    ({ workspaceRoot, ...input }) =>
      Effect.gen(function* () {
        const projects = yield* Project.ProjectService;
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            (input.scripts?.length ?? 0) > 0 ||
            (input.trackedFolders?.length ?? 0) > 0 ||
            input.createWorkspaceRootIfMissing !== undefined ||
            (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders
            .createNamedProject({
              name: input.title,
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          const project = yield* projects
            .getById(created.projectId)
            .pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
              ),
            );
          return {
            ...(yield* withSavedProjectSettingsAfterCreate)(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          };
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
          });
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t3_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t3_project_clone: McpToolAccess.writesEnvironment(
    (input) =>
      Effect.gen(function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
      }),
    // An existing destination is never adopted.
    { linkedCallers: "allowed" },
  ),
});
