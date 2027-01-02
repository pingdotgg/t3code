import {
  type EnvironmentId,
  GitRefName,
  MessageId,
  ThreadId,
  ProjectId,
  trimAsciiWhitespace,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  linkOriginIsFenced,
  normalizeThreadGroup,
  threadGroupHasCycle,
  withExplicitThreadGroupParents,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  orchestratorMcpOutsideLaunchNext,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project as ProjectRecord } from "@t3tools/contracts/project";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import type * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import { resolveTarget } from "../../../pullRequest/pullRequestTarget.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { firstListedModel, replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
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
const isMissingFolderError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);
const isNotFolderError = Schema.is(WorkspacePaths.WorkspaceRootNotDirectoryError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError")
    return isMissingFolderError(error.cause) || isNotFolderError(error.cause)
      ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.cause.message })
      : unavailable();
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
  const registered = yield* git
    .findWorktreePath(workspaceRoot, worktreePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (registered !== null) return registered;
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
      // NON_REPOSITORY_FATAL reads English.
      env: { LANGUAGE: "C" },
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
  const branch = head?.exitCode === 0 ? trimAsciiWhitespace(head.stdout) : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model, workspace and actions that new threads use. */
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
      defaultThreadEnvMode:
        resolved.sources.defaultThreadEnvMode === "project"
          ? resolved.settings.defaultThreadEnvMode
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

/** A linked environment gets no `next`: its own caller may be a thread, which can be woken. */
const withOutsideNext = (
  scope: McpInvocationContext.McpInvocationScope,
  launched: Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch>,
  environmentId?: EnvironmentId,
) =>
  scope.thread !== undefined || scope.client?.linked === true || launched.runId === null
    ? launched
    : {
        ...launched,
        next: orchestratorMcpOutsideLaunchNext({
          ...(environmentId === undefined ? {} : { environmentId }),
          threadId: launched.threadId,
          runId: launched.runId,
        }),
      };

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
          message:
            "A new thread accepts only pending attachment uploads. Upload each file with t3_attachment_prepare_upload and pass the returned id; ids from sent messages cannot be reused. No thread was created.",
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
          const startFromOrigin =
            input.workspaceStrategy.startFromOrigin ?? projectSettings?.newWorktreesStartFromOrigin;
          const { workspaceRoot } = project;
          const remoteDefault = yield* Effect.gen(function* () {
            const remoteName = yield* git.resolvePrimaryRemoteName(workspaceRoot);
            const branch = yield* git.resolveDefaultBranchName(workspaceRoot, remoteName);
            if (branch === null) return null;
            // Without a fetch, the remote-tracking branch can be older than the local one.
            const startsLocal =
              startFromOrigin === false &&
              (yield* git
                .resolveCommit({ cwd: workspaceRoot, revision: `refs/heads/${branch}` })
                .pipe(Effect.isSuccess));
            return GitRefName.make(startsLocal ? branch : `${remoteName}/${branch}`);
          }).pipe(Effect.orElseSucceed(() => null));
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
      // The thread runs in this folder, whose own provider config can add models and options.
      const cwd =
        workspaceStrategy?.type === "existing_worktree"
          ? workspaceStrategy.worktreePath
          : project?.workspaceRoot;
      let validatedModelSelection = input.modelSelection;
      if (!replaying && input.modelSelection !== undefined) {
        const requestedSelection = input.modelSelection;
        const { instanceId, model } = requestedSelection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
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
          const savedOptions =
            requestedSelection.options === undefined && projectSettings !== undefined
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
      const models = projectDefaults && {
        settings: projectDefaults,
        providers: yield* ProviderRegistry.ProviderRegistry.pipe(
          Effect.flatMap((registry) => registry.getProviders),
        ),
      };
      const resolvedSelection =
        launchedModel ??
        validatedModelSelection ??
        caller?.modelSelection ??
        (models
          ? resolveNewThreadModelSelection({
              defaultSelection:
                replaceHiddenModel(models, projectId, models.settings.defaultModelSelection) ??
                firstListedModel(models, projectId, null),
              fallbackSelection: replaceHiddenModel(
                models,
                projectId,
                models.settings.fallbackModelSelection,
              ),
              ...models,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection
          : null) ??
        undefined;
      if (resolvedSelection === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
        });
      // A caller's own selection is inherited as it is, like a delegated task's.
      const modelSelection =
        !replaying &&
        OrchestrationMcp.isAgentCaller(scope) &&
        (validatedModelSelection !== undefined || caller === undefined)
          ? OrchestrationMcp.agentStartedSelection(
              resolvedSelection,
              yield* (yield* ProviderRegistry.ProviderRegistry).getProviders,
              cwd,
            )
          : resolvedSelection;
      // A task delegated over a link does have a parent: `runtimeMode` is already that thread's
      // mode, capped by the link's access.
      let startedRuntimeMode =
        projectDefaults !== undefined &&
        input.runtimeMode === undefined &&
        (linkOrigin === undefined || input.delegatedFrom === undefined)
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
      const requestedGroup = scope.threadGroups === true ? input.group : undefined;
      if (requestedGroup !== undefined && threadGroupHasCycle(requestedGroup)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Thread group ancestry cannot contain cycles.",
        });
      }
      const explicitGroup: ThreadGroup | undefined =
        requestedGroup === undefined ? undefined : normalizeThreadGroup(requestedGroup);
      const launchedFrom = McpInvocationContext.callerThread(scope);
      // Only the link's own session names a parent or a workflow run there. An agent in a thread
      // a link started inherits `linkOrigin`, but no parent or run would own what it claimed.
      const fromLink = scope.client?.linked === true;
      const launch = ThreadMessageIntake.launchThread({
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
        ...(explicitGroup === undefined ? {} : { group: explicitGroup }),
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
        ...(fromLink && input.delegatedFrom !== undefined
          ? { delegatedFrom: input.delegatedFrom }
          : {}),
        ...(launchedFrom === undefined ? {} : { launchedFrom }),
        ...(fromLink && input.workflowRun !== undefined ? { workflowRun: input.workflowRun } : {}),
      });
      const result = yield* (
        caller === undefined
          ? launch
          : SpawnGroup.besideLinkedLaunches(
              context.threads,
              caller.id,
              launch,
              (launched) => launched.projection.thread.group,
            )
      ).pipe(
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
      if (input.clientRequestId !== undefined && result.replayedDifferentMessage) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `clientRequestId ${input.clientRequestId} was already used for a different message. Use a new clientRequestId to launch another thread.`,
        });
      }
      const thread = result.projection.thread;
      const run = ThreadLaunch.initialRun(result, messageId);
      const link = McpInvocationContext.threadLinkFor(scope, thread.id, thread.title);
      if (input.notifyOnCompletion === true && caller !== undefined && run !== undefined)
        yield* (yield* LaunchNotices.LaunchNotices).watch({
          callerId: caller.id,
          environmentId: null,
          threadId: thread.id,
          projectId: thread.projectId,
          runId: run.id,
          link: link ?? null,
        });
      return withOutsideNext(scope, {
        threadId: thread.id,
        link,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      });
    }),
  // The launched thread carries the caller's link, if it has one.
  "stamped",
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: McpToolAccess.afterForwarding(
    launchesThread,
    (input, environmentId, launched) =>
      Effect.gen(function* () {
        const { scope, threads, caller } = yield* loadCaller();
        const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
        if (input.notifyOnCompletion === true && caller !== undefined && launched.runId !== null)
          yield* (yield* LaunchNotices.LaunchNotices).watch({
            callerId: caller.id,
            environmentId,
            threadId: launched.threadId,
            projectId: launched.projectId,
            runId: launched.runId,
            link: launched.link ?? null,
          });
        if (caller === undefined || Option.isNone(forwarding))
          return withOutsideNext(scope, launched, environmentId);
        // The machine there refuses while its Thread groups is off, and an older one has no such tool.
        if (scope.threadGroups === true && input.group !== undefined) {
          yield* forwarding.value.call(scope, ThreadToolkit.tools.t3_thread_group, environmentId, {
            threadId: launched.threadId,
            action: "group",
            group: withExplicitThreadGroupParents(input.group),
          });
          return launched;
        }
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
      }).pipe(Effect.orElseSucceed(() => launched)),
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
        const { projectId, workspace: scratch } = yield* handoffs.destination(input, uploadOwner);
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
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const { instanceId, options } = input.modelSelection;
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
          picked: input.modelSelection.options,
          descriptors: providerOptionDescriptors(provider),
          held: undefined,
        });
        // A mode this provider does not offer steps down, so the thread shows what it runs in.
        const offeredMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
          modelSelection: input.modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
        const imports = yield* ThreadImportService.ThreadImportService;
        const bundle = input.bundle;
        const workspace =
          bundle === undefined
            ? scratch
            : () =>
                handoffs.applyBundle({
                  projectId,
                  repoRoot: project.workspaceRoot,
                  handoffId: input.source.handoffId,
                  fenced: linkOrigin !== undefined && linkOriginIsFenced(linkOrigin),
                  bundle,
                  subagentBranches: input.subagentBranches,
                  uploadOwner,
                });
        // A moved thread keeps its group only where Thread groups is on.
        const { group, ...moved } = input;
        return yield* imports
          .importThread({
            ...moved,
            projectId,
            ...(scope.threadGroups === true && group !== undefined ? { group } : {}),
            ...(worktreePath === undefined ? {} : { worktreePath }),
            runtimeMode: offeredMode,
            interactionMode,
            linkOrigin,
            ...(workspace === undefined ? {} : { workspace }),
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
              useProjectsFolder: true,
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
