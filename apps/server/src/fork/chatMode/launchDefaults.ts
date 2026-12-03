import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type Project as ProjectRecord,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerProvider,
  T3_PROJECT_FILE_NAME,
  type TaskFolderError,
} from "@t3tools/contracts";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import * as OrchestrationMcp from "../../mcp/OrchestratorMcpService.ts";
import { unavailable } from "../../mcp/threadAccess.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

const projectFileThreadEnvMode = Effect.fn("ChatModeHttp.projectFileThreadEnvMode")(function* (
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

const defaultWorktreeStrategy = Effect.fn("ChatModeHttp.defaultWorktreeStrategy")(function* (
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
      "Could not read the project's current branch for the new worktree. No thread was created. Retry later.",
  });
  const commit = yield* git
    .execute({
      operation: "chatModeHttp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr))) {
    return undefined;
  }
  if (commit?.exitCode !== 0) return yield* unreadable;
  const head = yield* git
    .execute({
      operation: "chatModeHttp.defaultWorktreeStrategy",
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

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
): string {
  if (error._tag === "TaskFolderError") {
    return "Check the project's tracked Git folders.";
  }
  if (error._tag === "ThreadLaunchNotRepositoryError") {
    return "Configure the project to launch in its root folder, or pass a Git repository projectId.";
  }
  if (error._tag === "ThreadLaunchBranchExistsError") {
    return "A generated worktree branch already exists.";
  }
  if (error._tag === "ThreadLaunchBranchConflictError") {
    return "The worktree branch name conflicts with an existing branch.";
  }
  return strategy.startFromOrigin === true
    ? "No local or remote branch matched the project's base ref."
    : "Check that the project's base ref resolves to a commit.";
}

export const resolveChatHttpLaunchDefaults = Effect.fn("ChatModeHttp.resolveLaunchDefaults")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly project: ProjectRecord | undefined;
    readonly replaying: boolean;
    readonly launchedModel: ModelSelection | undefined;
    readonly requestedRuntimeMode: RuntimeMode | undefined;
    readonly requestedInteractionMode: ProviderInteractionMode | undefined;
    readonly requestedModelSelection: ModelSelection | undefined;
  }) {
    const { projectId, project, replaying, launchedModel } = input;
    const baseRuntimeMode: RuntimeMode = input.requestedRuntimeMode ?? "full-access";
    const interactionMode: ProviderInteractionMode = input.requestedInteractionMode ?? "default";

    let validatedModelSelection = input.requestedModelSelection;
    if (!replaying && input.requestedModelSelection !== undefined) {
      const requestedSelection = input.requestedModelSelection;
      const { instanceId, model } = requestedSelection;
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const cwd = project?.workspaceRoot;
      const validateSelection = Effect.fn("ChatModeHttp.validateLaunchModelSelection")(function* (
        providers: ReadonlyArray<ServerProvider>,
      ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
        const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        if (provider === undefined) return requestedSelection;
        yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
        const options = yield* OrchestrationMcp.validateModelOptions(
          provider,
          model,
          requestedSelection.options,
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
              (error) => error.code === "model_unavailable",
              () =>
                ProjectService.ProjectService.pipe(
                  Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                  Effect.flatMap((scanCwd) =>
                    registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                  ),
                  Effect.flatMap(validateSelection),
                ),
            ),
          );
    }

    const projectSettings =
      replaying || project === undefined
        ? undefined
        : yield* ServerSettings.ServerSettingsService.pipe(
            Effect.flatMap((settings) => settings.getSettings),
            Effect.mapError(unavailable),
            Effect.map((settings) => resolveProjectSettings(settings, projectId, project).settings),
          );

    const requestedStrategy =
      project !== undefined &&
      projectSettings !== undefined &&
      (projectSettings.defaultThreadEnvMode ??
        (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
        ? yield* defaultWorktreeStrategy(project.workspaceRoot)
        : undefined;

    const strategy =
      projectSettings !== undefined &&
      requestedStrategy?.type === "worktree" &&
      requestedStrategy.startFromOrigin === undefined
        ? {
            ...requestedStrategy,
            startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
          }
        : requestedStrategy;

    if (!replaying && strategy?.type === "worktree") {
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
    }

    const providers = replaying
      ? undefined
      : yield* ProviderRegistry.ProviderRegistry.pipe(
          Effect.flatMap((registry) => registry.getProviders),
        );

    const modelSelection =
      launchedModel ??
      validatedModelSelection ??
      (projectSettings !== undefined && providers !== undefined
        ? resolveNewThreadModelSelection({
            defaultSelection: projectSettings.defaultModelSelection,
            fallbackSelection: projectSettings.fallbackModelSelection,
            providers,
            settings: projectSettings,
            projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          }).selection
        : null) ??
      undefined;

    if (modelSelection === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass modelSelection: the project has no default model.",
      });
    }

    let startedRuntimeMode: RuntimeMode =
      projectSettings !== undefined && input.requestedRuntimeMode === undefined
        ? yield* resolveRuntimeMode(baseRuntimeMode, projectSettings.defaultRuntimeMode).pipe(
            Effect.orElseSucceed(() => baseRuntimeMode),
          )
        : baseRuntimeMode;

    if (!replaying && providers !== undefined) {
      startedRuntimeMode = yield* resolveRuntimeMode(
        startedRuntimeMode,
        input.requestedRuntimeMode,
        {
          modelSelection,
          supportedRuntimeModes: providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          )?.supportedRuntimeModes,
        },
      );
    }

    return {
      modelSelection,
      runtimeMode: startedRuntimeMode,
      interactionMode,
      workspaceStrategy: strategy ?? ({ type: "root" } as const),
    };
  },
);
