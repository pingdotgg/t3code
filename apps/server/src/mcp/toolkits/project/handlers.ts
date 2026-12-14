import { threadWork } from "@t3tools/contracts/orchestrationV2";
import { linkedQuotaProof } from "../../../orchestration-v2/AutoQuotaRouting.ts";
import {
  CommandId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project as ProjectRecord } from "@t3tools/contracts/project";
import {
  type RepoCapBypass,
  delegatedRoleTag,
  isNonImplementationDelegatedRole,
  passiveIntentOf,
} from "@t3tools/contracts/repoCap";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  OrchestratorAutoRouteUnavailableError,
  OrchestratorRuntimeModeAboveCeilingError,
} from "../../../orchestration-v2/Orchestrator.ts";
import * as AccountRouting from "../../../orchestration-v2/AccountRouting.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../../../resourceTelemetry/MemoryAdmission.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as MachinePlacement from "../../../peer/MachinePlacement.ts";
import * as RepoCapTuner from "../../../peer/RepoCapTuner.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { mayHaveStartedPeerLaunch } from "../../../peer/PeerFailure.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RepoConcurrencyAdmission from "../../../peer/RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "../../../peer/RepoWorktreeCapacity.ts";
import { withRepoSlotOrUserRequest } from "../../../peer/RepoCapUserRequest.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import { latestActiveRun } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectEnrichmentService from "../../../project/ProjectEnrichmentService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { defaultWorktreeStrategy as defaultBranchWorktreeStrategy } from "../../../vcs/defaultWorktreeStrategy.ts";
import { findProjectWorktree } from "../../../vcs/projectWorktree.ts";
import { makeKeyedGate } from "../../../keyedGate.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as DateTime from "effect/DateTime";
import { pinnedModelSelection } from "@t3tools/shared/model";
import { autoModePick } from "@t3tools/shared/serverSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  advertisedSlug,
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import { withResolvedAttachments } from "../attachment/references.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import { clientRequestIdReusedMessage } from "../../clientRequestReuse.ts";
import {
  assertTargetWithinLimits,
  type Caller,
  type CallerLimits,
  dispatchFailure,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { type LaunchWorkspaceStrategy, ProjectToolkit } from "./tools.ts";

const isAutoRouteUnavailable = Schema.is(OrchestratorAutoRouteUnavailableError);
const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

/** What a caller can do about a base ref, by the lookup that found it unusable. */
const BASE_REF_REFUSAL_NEXT_STEP: Record<ThreadLaunch.ThreadLaunchBaseRefLookup, string> = {
  checkout:
    "Pass a branch, tag, or commit that exists there, or set startFromOrigin:true if it exists only on a remote.",
  "no-remote": "Pass a branch, tag, or commit that exists there, or add a remote that has it.",
  "remotes-lack-commit":
    "Push the commit to one of those remotes, or pass a branch, tag, or commit that exists there.",
  "not-a-commit": "Pass a branch, tag, or commit SHA instead.",
};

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
    | TaskFolderError,
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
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
  return BASE_REF_REFUSAL_NEXT_STEP[error.lookup];
}

/** Git giving no answer about a project's repository is not a project without one. */
function repositoryReadFailure(error: Project.ProjectRepositoryReadError) {
  return error._tag === "RepositoryIdentityLookupError"
    ? new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Could not read which repository a project holds: ${error.message} Try again.`,
      })
    : unavailable();
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const worktree = yield* findProjectWorktree(
    yield* GitVcsDriver.GitVcsDriver,
    yield* FileSystem.FileSystem,
    workspaceRoot,
    worktreePath,
  );
  if (typeof worktree === "string") return worktree;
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

/** A new worktree that names no base starts from the project's default branch, as a scheduled task does. */
const withWorktreeBase = Effect.fn("mcp.withWorktreeBase")(function* <R>(
  requested: LaunchWorkspaceStrategy | undefined,
  readProject: Effect.Effect<
    { readonly workspaceRoot: string } | undefined,
    OrchestratorMcpFailure,
    R
  >,
) {
  if (requested?.type !== "worktree") return requested;
  if (requested.baseRef !== undefined) return { ...requested, baseRef: requested.baseRef };
  const project = yield* readProject;
  if (project === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The project was not found.",
    });
  const fallback = yield* defaultBranchWorktreeStrategy(
    yield* GitVcsDriver.GitVcsDriver,
    project.workspaceRoot,
    { fromOrigin: requested.startFromOrigin ?? true },
  );
  return {
    ...requested,
    baseRef: fallback.baseRef,
    startFromOrigin: fallback.startFromOrigin,
  };
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off - a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const checkKeyedLaunchTarget = Effect.fn("mcp.checkKeyedLaunchTarget")(function* (
  caller: Caller,
  limits: CallerLimits,
  projectId: ProjectId,
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "projectId" | "deletedAt" | "runtimeMode" | "interactionMode" | "linkOrigin"
  >,
) {
  if (thread.projectId !== projectId || thread.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The launch does not belong to a live thread in that project.",
    });
  }
  yield* assertSameLink(caller, thread);
  yield* assertTargetWithinLimits(limits, thread);
});

/** A project's default model, checked as a launch's is where its provider is registered here. */
const checkedDefaultModel = Effect.fn("mcp.checkedDefaultModel")(function* (
  selection: ModelSelection | null | undefined,
) {
  return selection == null
    ? selection
    : yield* OrchestrationMcp.requireRegisteredModelSelection(
        yield* (yield* ProviderRegistry.ProviderRegistry).getProviders,
        selection,
      );
});

type LaunchPlacement = Effect.Success<ReturnType<typeof MachinePlacement.resolveLaunchPlacement>>;

const REMEMBERED_LAUNCH_PLACEMENTS = 1_000;
/**
 * Where each keyed launch went, so a retry, or a second call racing the first, goes to the same
 * machine and replays there instead of starting a second thread elsewhere. Kept in memory only.
 */
interface RememberedPlacement {
  readonly projectId: ProjectId;
  readonly placed: Deferred.Deferred<LaunchPlacement>;
}
const launchPlacements = new Map<CommandId, RememberedPlacement>();

const rememberPlacement = (commandId: CommandId, entry: RememberedPlacement) => {
  if (!launchPlacements.has(commandId) && launchPlacements.size >= REMEMBERED_LAUNCH_PLACEMENTS) {
    const oldest = launchPlacements.keys().next();
    if (oldest.done !== true) launchPlacements.delete(oldest.value);
  }
  launchPlacements.set(commandId, entry);
};

/** Drops a memo unless a newer attempt with the same key replaced it. */
const forgetPlacement = (commandId: CommandId, entry: RememberedPlacement) => {
  if (launchPlacements.get(commandId) === entry) launchPlacements.delete(commandId);
};

/**
 * The linked machine a new worktree thread naming no environment goes to, as `delegate_task`
 * places one: the least-loaded one holding the project, or none to launch here.
 */
const placeLaunch = Effect.fn("mcp.placeLaunch")(function* (input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly commandId: CommandId;
  readonly keyed: boolean;
  readonly projectId: ProjectId;
  readonly linkOrigin: Parameters<typeof MachinePlacement.resolveLaunchPlacement>[0]["linkOrigin"];
  readonly workspaceStrategy: LaunchWorkspaceStrategy | undefined;
  readonly hasAttachments: boolean;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode | undefined;
}) {
  if (input.workspaceStrategy?.type !== "worktree") return undefined;
  if (yield* McpToolAccess.NamedThisEnvironment) return undefined;
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  if (Option.isNone(peerLinks) || Option.isNone(forwarding)) return undefined;
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  // The other machine may give an alias another meaning, so the model goes by its slug here.
  const modelSelection = {
    ...input.modelSelection,
    model: advertisedSlug(
      providers.find((provider) => provider.instanceId === input.modelSelection.instanceId),
      input.modelSelection.model,
    ),
  };
  const projects = yield* Project.ProjectService;
  const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const git = yield* GitVcsDriver.GitVcsDriver;
  const repoCapTuner = yield* Effect.serviceOption(RepoCapTuner.RepoCapTuner);
  const worktreeCapacity = Option.getOrUndefined(
    yield* Effect.serviceOption(RepoWorktreeCapacity.RepoWorktreeCapacity),
  );
  const readRepositoryIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectEnrichmentService.ProjectEnrichmentService),
  )?.readRepositoryIdentity;
  const resolve = MachinePlacement.resolveLaunchPlacement({
    scope: input.scope,
    projectId: input.projectId,
    linkOrigin: input.linkOrigin,
    workspaceStrategy: input.workspaceStrategy,
    modelSelection,
    runtimeMode: input.runtimeMode,
    hasAttachments: input.hasAttachments,
    localCapacity: () =>
      MachinePlacement.readLocalCapacity({
        hostResources,
        memoryAdmission,
        projections,
        projects,
        readRepositoryIdentity,
        repoCapTuner,
        worktreeCapacity,
      }),
    peerLinks: peerLinks.value,
    peerForwarding: forwarding.value,
    projects,
    git,
  });
  let placed: LaunchPlacement;
  let entry: RememberedPlacement | undefined;
  const remembered = input.keyed ? launchPlacements.get(input.commandId) : undefined;
  if (remembered !== undefined) {
    entry = remembered;
    if (remembered.projectId !== input.projectId)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This clientRequestId already launched a thread in another project. Pass a new clientRequestId.",
      });
    placed = yield* Deferred.await(remembered.placed);
  } else if (!input.keyed) placed = yield* resolve;
  else {
    const current = { projectId: input.projectId, placed: Deferred.makeUnsafe<LaunchPlacement>() };
    entry = current;
    rememberPlacement(input.commandId, current);
    // Bounded by the probe timeout; a caller giving up must not fail a retry waiting on it. A
    // launch placed here stays remembered too, so a racing duplicate cannot go elsewhere.
    placed = yield* Effect.uninterruptible(
      resolve.pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (exit._tag === "Failure") forgetPlacement(input.commandId, current);
            return Deferred.done(current.placed, exit);
          }),
        ),
      ),
    );
  }
  if (placed === undefined) return undefined;
  const { workspaceStrategy } = input;
  return {
    environmentId: placed.environmentId,
    projectId: placed.projectId,
    // A ref name can mean another commit there, or nothing, so the other machine gets the commit.
    workspaceStrategy:
      placed.commitSha === undefined
        ? workspaceStrategy
        : { ...workspaceStrategy, baseRef: placed.commitSha, startFromOrigin: true },
    modelSelection,
    forwarding: forwarding.value,
    /** Lets a retry place the launch again after the other machine refused it outright. */
    forget: (failure: OrchestratorMcpFailure) =>
      Effect.sync(() => {
        if (entry !== undefined && !mayHaveStartedPeerLaunch(failure))
          forgetPlacement(input.commandId, entry);
      }),
    /**
     * A refused launch starting here instead holds a retry here too, where the command dedupes it,
     * until the start here is refused outright.
     */
    keepHere: Effect.sync(() => {
      if (entry === undefined) return (_failure: OrchestratorMcpFailure) => Effect.void;
      const here = { projectId: input.projectId, placed: Deferred.makeUnsafe<LaunchPlacement>() };
      Deferred.doneUnsafe(here.placed, Effect.undefined);
      rememberPlacement(input.commandId, here);
      return (failure: OrchestratorMcpFailure) =>
        Effect.sync(() => {
          if (!mayHaveStartedPeerLaunch(failure)) forgetPlacement(input.commandId, here);
        });
    }),
  };
});

/**
 * Shows the launched chat in the caller's timeline, as create_threads does. The record belongs to
 * the caller's active run in the same project; a launch into another project or from outside a
 * turn has no run to show it in.
 */
const recordLaunchedThread = Effect.fn("mcp.recordLaunchedThread")(function* (
  context: Caller,
  caller: OrchestrationV2ThreadShell,
  launch: {
    readonly commandId: CommandId;
    readonly targetThreadId: ThreadId;
    readonly targetProjectId: ProjectId;
    readonly targetRunId: RunId | null;
  },
) {
  if (launch.targetProjectId !== caller.projectId) return;
  const callerRun = latestActiveRun(
    yield* context.threads.getThreadRecords(caller.id, ["runs"]).pipe(Effect.mapError(unavailable)),
  );
  if (callerRun === undefined || callerRun.rootNodeId === null) return;
  yield* context.threads
    .dispatch({
      type: "thread.created.record",
      commandId: CommandId.make(`${launch.commandId}:record-launched-thread`),
      parentThreadId: caller.id,
      parentRunId: callerRun.id,
      parentNodeId: callerRun.rootNodeId,
      targetThreadId: launch.targetThreadId,
      targetRunId: launch.targetRunId,
    })
    .pipe(Effect.mapError(dispatchFailure));
});

/** One launch per scope key at a time, so two at once cannot both find no thread and both start one. */
const scopedLaunchGate = makeKeyedGate();
/** A retry must see the first launch's thread before it asks for another repository slot. */
const keyedLaunchGate = makeKeyedGate();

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
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) => {
      let releaseHere: ((failure: OrchestratorMcpFailure) => Effect.Effect<void>) | undefined;
      const launch = Effect.fnUntraced(function* (
        commandId: CommandId,
        threadId: ThreadId,
        delegatedFrom: typeof input.delegatedFrom,
      ) {
        const context = yield* readCaller();
        const { caller, scope } = context;
        const phase = typeof input.auto === "object" ? input.auto : undefined;
        if (phase && phase.quotaAware !== true && (!delegatedFrom || !input.launchId))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Only a linked delegation can preview or confirm a workflow profile.",
          });
        if (phase?.quotaAware === "preview" && (input.message || input.attachments?.length))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A route preview does not accept a prompt.",
          });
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
        if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
          });
        if (Object.is(input.modelSelection, null))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              'Invalid argument "modelSelection": must be an object or omitted, not null. Omit "modelSelection" to inherit the caller or project default model.',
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
        const limits = { runtimeMode, interactionMode };
        if (launched !== null) yield* checkKeyedLaunchTarget(context, limits, projectId, launched);
        if (launched !== null && input.message !== undefined) {
          const earlier = (yield* context.threads
            .getMessagesById(threadId, [messageId])
            .pipe(Effect.mapError(unavailable))).get(messageId);
          if (earlier !== undefined && earlier.text !== input.message)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: clientRequestIdReusedMessage(input.clientRequestId ?? "", {
                what: "launch",
                text: earlier.text,
              }),
            });
        }
        if (launched === null && input.scopeKey !== undefined) {
          const open = yield* context.threads
            .getShellSnapshot({
              projectId,
              location: "active",
              unsettledOnly: true,
              scopeKey: input.scopeKey,
            })
            .pipe(Effect.mapError(unavailable));
          // A caller gets back only a thread a replay of its own launch could return: started
          // through the same link, or through none, and within its limits.
          const visible = yield* Effect.filter(open.threads, (thread) =>
            thread.linkOrigin?.sessionId !== linkOrigin?.sessionId
              ? Effect.succeed(false)
              : assertTargetWithinLimits(limits, thread).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                ),
          );
          const existing = visible.at(-1);
          if (existing !== undefined)
            return {
              threadId: existing.id,
              link: McpInvocationContext.threadLinkFor(scope, existing.id),
              projectId: existing.projectId,
              modelSelection: existing.modelSelection,
              runId: existing.activeRunId,
              status: existing.activeRunId === null ? null : (existing.activityRunStatus ?? null),
              existingForScopeKey: true as const,
            };
        }
        const launchedModel = launched?.modelSelection;
        const replaying = launchedModel !== undefined;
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
        const workspaceStrategy =
          project !== undefined && input.workspaceStrategy?.type === "existing_worktree"
            ? {
                ...input.workspaceStrategy,
                worktreePath: yield* projectWorktreePath(
                  project.workspaceRoot,
                  input.workspaceStrategy.worktreePath,
                ),
              }
            : input.workspaceStrategy;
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
        // A caller outside a thread has nothing to inherit, so it starts with the
        // project's effective defaults, as the composer does. Its mode stays
        // within the ceiling it was approved with.
        const projectDefaults = caller === undefined ? projectSettings : undefined;
        // A route preview, its confirmation and the started thread all run in this mode.
        const launchRuntimeMode =
          projectDefaults !== undefined && input.runtimeMode === undefined
            ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
                Effect.orElseSucceed(() => runtimeMode),
              )
            : runtimeMode;
        const strictAuto = typeof input.auto === "object" ? input.auto : undefined;
        const useAuto = input.auto === true || strictAuto !== undefined;
        if (phase?.quotaAware === "preview") {
          const preview = context.threads.previewQuotaRoute;
          if (!preview)
            return yield* new OrchestratorMcpFailure({
              code: "auto_mode_unavailable",
              message: "The destination cannot preview quota-aware Auto.",
            });
          const mode = input.runtimeMode ?? launchRuntimeMode;
          const ready = yield* preview({
            projectId,
            workClass: "delegated",
            runtimeMode: mode,
            ...(workspaceStrategy?.type === "existing_worktree"
              ? { cwd: workspaceStrategy.worktreePath }
              : {}),
            linkedSeat: phase.seat ?? {
              participant: { id: "delegate" },
              assignments: [],
              excludedDrivers: [],
            },
            ...(phase.seat?.participant.role ? { role: phase.seat.participant.role } : {}),
            ...(phase.options ? { requiredOptions: phase.options } : {}),
            accepts: (provider) =>
              !provider.supportedRuntimeModes?.length ||
              provider.supportedRuntimeModes.includes(mode),
          }).pipe(Effect.mapError(unavailable));
          if (ready.kind !== "ready" || ready.entitlement === null)
            return yield* new OrchestratorMcpFailure({
              code: "provider_unavailable",
              message: "The destination has no eligible Auto profile for this participant.",
            });
          return {
            threadId,
            projectId,
            modelSelection: ready.selection,
            runId: null,
            status: null,
            quotaBinding: {
              driver: ready.driver,
              proof: linkedQuotaProof(projectId, threadId, ready),
              ...(phase.seat?.participant.role ? { role: phase.seat.participant.role } : {}),
            },
          };
        }
        if (useAuto && input.modelSelection !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass auto:true or modelSelection, not both.",
          });
        if (!replaying && input.modelSelection?.quotaAwareAuto && input.auto !== false)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass auto:true to select Auto at the destination.",
          });
        // A quota-aware Auto request or its confirmed profile is not replaced by the role's model.
        const delegatedRole =
          delegatedFrom === undefined || strictAuto !== undefined
            ? undefined
            : input.delegatedTaskRole;
        const roleSelection =
          replaying || delegatedRole === undefined
            ? undefined
            : yield* OrchestrationMcp.resolveLinkedDelegatedTaskModel({
                role: delegatedRole.role,
                explicitOptions: delegatedRole.options,
                auto: delegatedRole.auto,
                settings: yield* ServerSettings.ServerSettingsService.pipe(
                  Effect.flatMap((settings) => settings.getSettings),
                  Effect.mapError(unavailable),
                ),
                projectId,
                providers: yield* (yield* ProviderRegistry.ProviderRegistry).getProviders,
                adapterIds:
                  yield* (yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2).list(),
              });
        let namedSelection =
          replaying || roleSelection !== undefined ? undefined : input.modelSelection;
        if (namedSelection !== undefined) {
          const requestedSelection = namedSelection;
          const { instanceId } = requestedSelection;
          const registry = yield* ProviderRegistry.ProviderRegistry;
          // The thread runs in this folder, whose own provider config can add models.
          const cwd =
            workspaceStrategy?.type === "existing_worktree"
              ? workspaceStrategy.worktreePath
              : project?.workspaceRoot;
          // A delegated task's options inherited there need not be offered here, as for
          // delegate_task: only the ones its agent named. A link that marks none counts all.
          const inheritedIds =
            delegatedFrom === undefined
              ? undefined
              : new Set(
                  input.inheritedOptionIds ??
                    (requestedSelection.options ?? []).map((option) => option.id),
                );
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
            return yield* OrchestrationMcp.requireRegisteredModelSelection(
              provider === undefined ? [] : [provider],
              requestedSelection,
              inheritedIds,
              inheritedIds !== undefined &&
                requestedSelection.options?.some((option) => !inheritedIds.has(option.id)) === true,
            );
          });
          const checked = validateSelection(yield* registry.getProviders);
          namedSelection = yield* cwd === undefined
            ? checked
            : checked.pipe(
                Effect.catchIf(
                  (error) => error.code === "model_unavailable",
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
        const autoPick =
          replaying || roleSelection !== undefined || !useAuto || phase?.quotaAware === "confirm"
            ? undefined
            : autoModePick({
                settings: yield* ServerSettings.ServerSettingsService.pipe(
                  Effect.flatMap((settings) => settings.getSettings),
                  Effect.mapError(unavailable),
                ),
                accounts: yield* (yield* ProviderRegistry.ProviderRegistry).getProviders,
                projectId,
              });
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
        const basedStrategy =
          projectSettings !== undefined &&
          requestedStrategy?.type === "worktree" &&
          requestedStrategy.startFromOrigin === undefined
            ? {
                ...requestedStrategy,
                startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
              }
            : requestedStrategy;
        const base = yield* withWorktreeBase(
          basedStrategy,
          project === undefined
            ? Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.getById(projectId)),
                Effect.mapError(unavailable),
                Effect.map(Option.getOrUndefined),
              )
            : Effect.succeed(project),
        );
        const requiredCommit = input.requiredWorktreeCommit;
        if (
          requiredCommit !== undefined &&
          (delegatedFrom === undefined ||
            base?.type !== "worktree" ||
            base.baseRef !== requiredCommit)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A required worktree commit must be the worktree base of a linked delegation.",
          });
        }
        if (
          input.reviewHead !== undefined &&
          (requiredCommit !== input.reviewHead || input.outputSchema === undefined)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "A review head must be the required worktree commit of a launch that asks for output.",
          });
        }
        const strategy =
          delegatedFrom !== undefined && base?.type === "worktree"
            ? {
                ...base,
                ...(input.matchedRemote === undefined
                  ? {}
                  : { preferredRemote: input.matchedRemote }),
                ...(requiredCommit === undefined
                  ? {}
                  : { exactCommit: true as const, startFromOrigin: true }),
              }
            : base;
        // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
        // A keyed launch already placed replays where it went, whatever this machine's refs are now.
        if (!replaying && strategy?.type === "worktree" && !launchPlacements.has(commandId))
          yield* ThreadLaunch.ThreadLaunchService.pipe(
            Effect.flatMap((launches) =>
              launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    requiredCommit === undefined
                      ? "invalid_request"
                      : "worktree_commit_unavailable",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error)}`,
                }),
            ),
          );
        const startingSelection =
          launchedModel ??
          roleSelection ??
          namedSelection ??
          (phase?.quotaAware === "confirm"
            ? { ...phase.selection, quotaAwareAuto: true, quotaBinding: phase.binding }
            : undefined) ??
          (autoPick && strictAuto?.quotaAware === true && strictAuto.options
            ? { ...autoPick, options: strictAuto.options }
            : autoPick) ??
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
                background: true,
              }).selection
            : null) ??
          undefined;
        const modelSelection =
          !replaying &&
          (input.auto === false || namedSelection !== undefined) &&
          startingSelection !== undefined
            ? pinnedModelSelection(startingSelection)
            : startingSelection;
        if (modelSelection === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
          });
        // A scoped launch stays here, where the next launch with its key can find it.
        const placement =
          replaying || delegatedFrom !== undefined || input.scopeKey !== undefined
            ? undefined
            : yield* placeLaunch({
                scope,
                commandId,
                keyed: input.clientRequestId !== undefined,
                projectId,
                linkOrigin,
                workspaceStrategy: input.workspaceStrategy,
                hasAttachments: (input.attachments ?? []).length > 0,
                modelSelection,
                runtimeMode: input.runtimeMode ?? (caller === undefined ? undefined : runtimeMode),
              });
        if (placement !== undefined) {
          // Only a link sets these, and the project id is the other machine's own.
          const {
            environmentId: _here,
            delegatedFrom: _delegatedFrom,
            launchId: _launchId,
            inheritedOptionIds: _inheritedOptionIds,
            matchedRemote: _matchedRemote,
            delegatedRole: _delegatedRole,
            delegatedTaskRole: _delegatedTaskRole,
            auto: _auto,
            modelSelection: _modelSelection,
            ...forwardedWithoutModel
          } = input;
          const launchedThere = yield* placement.forwarding
            .call(
              scope,
              ProjectToolkit.tools.t3_thread_launch,
              placement.environmentId,
              {
                ...(placement.modelSelection.quotaAwareAuto === true
                  ? // Auto names this machine's account, so the other machine picks its own.
                    { ...forwardedWithoutModel, auto: input.auto ?? true }
                  : { ...forwardedWithoutModel, modelSelection: placement.modelSelection }),
                projectId: placement.projectId,
                workspaceStrategy: placement.workspaceStrategy,
                // A thread inherits its caller's modes, which the other machine cannot see.
                ...threadWork(input, caller),
                ...(caller === undefined
                  ? {}
                  : {
                      runtimeMode: input.runtimeMode ?? runtimeMode,
                      interactionMode: input.interactionMode ?? interactionMode,
                    }),
              },
              // A machine that predates the repo cap counts every launch, so it may ignore this.
              { ignorableArguments: ["capExemption", "workKey", "kind", "round"] },
            )
            .pipe(
              Effect.asSome,
              // An Auto start finds no account there before its thread exists, so it starts here.
              Effect.catchIf(
                (error) =>
                  placement.modelSelection.quotaAwareAuto === true &&
                  MachinePlacement.refusedBeforeStart(error),
                () =>
                  Effect.map(placement.keepHere, (release) => {
                    releaseHere = release;
                    return Option.none();
                  }),
              ),
              Effect.tapError(placement.forget),
            );
          if (Option.isSome(launchedThere))
            return { ...launchedThere.value, environmentId: placement.environmentId };
        }
        if (!replaying)
          yield* OrchestrationMcp.requireAccountWithRoom(
            {
              selection: modelSelection,
              projectId,
              allowFailover: delegatedFrom === undefined,
              background: true,
              ...(caller === undefined ? {} : { requesterThreadId: caller.id }),
              runtimeMode: input.runtimeMode ?? launchRuntimeMode,
              threadId,
              ...(workspaceStrategy?.type === "existing_worktree"
                ? { cwd: workspaceStrategy.worktreePath }
                : {}),
            },
            yield* Effect.serviceOption(AccountRouting.AccountRouting),
            modelSelection.quotaAwareAuto ? context.threads.previewQuotaRoute : undefined,
          );
        // Another machine's delegate_task child: judged by this machine's memory, which runs it.
        if (!replaying && delegatedFrom !== undefined)
          yield* OrchestrationMcp.requireMemoryForDelegation(
            yield* MemoryAdmission.MemoryAdmission,
          );
        const nonImplementationDelegatedRole =
          delegatedFrom !== undefined && isNonImplementationDelegatedRole(input.delegatedRole)
            ? delegatedRoleTag(input.delegatedRole)
            : undefined;
        const passiveIntent = passiveIntentOf(input.intent);
        const tags = [
          ...new Set(
            [nonImplementationDelegatedRole, passiveIntent].filter((tag) => tag !== undefined),
          ),
        ];
        const needsRepoSlot =
          !replaying && input.scratch !== true && interactionMode !== "plan" && tags.length === 0;
        const performLaunch = Effect.fn("mcp.performThreadLaunch")(function* (
          repoCapBypass: RepoCapBypass | undefined,
        ) {
          let startedRuntimeMode = launchRuntimeMode;
          if (!replaying) {
            const providers = modelSelection.quotaAwareAuto
              ? []
              : yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
            if (input.modelSelection === undefined) {
              const cwd =
                workspaceStrategy?.type === "existing_worktree"
                  ? workspaceStrategy.worktreePath
                  : project?.workspaceRoot;
              yield* refuseAgentModePick({
                callerRuntimeMode: context.limits.runtimeMode,
                picked: modelSelection.options,
                descriptors: providerOptionDescriptors(
                  OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
                    (candidate) => candidate.instanceId === modelSelection.instanceId,
                  ),
                ),
                held:
                  caller?.modelSelection.instanceId === modelSelection.instanceId
                    ? caller.modelSelection.options
                    : undefined,
              });
            }
            startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
              modelSelection,
              supportedRuntimeModes: providers.find(
                (provider) => provider.instanceId === modelSelection.instanceId,
              )?.supportedRuntimeModes,
            });
          }
          // A new thread owns no attachments yet, even on a replay: a replay claims again and
          // keeps the copies its first launch accepted.
          return yield* withResolvedAttachments(
            { requested: attachments, owned: [], context },
            (attachments) =>
              ThreadMessageIntake.launchThread({
                commandId,
                threadId,
                projectId,
                title: input.title,
                ...(input.generateTitle === undefined
                  ? {}
                  : { generateTitle: input.generateTitle }),
                ...(input.generateTitle === true ? {} : { titleRenamed: true }),
                modelSelection,
                runtimeMode: startedRuntimeMode,
                interactionMode,
                workspaceStrategy: strategy ?? { type: "root" },
                ...(input.message === undefined && attachments.length === 0
                  ? {}
                  : {
                      initialMessage: {
                        messageId,
                        ...(caller === undefined
                          ? {
                              demandId: McpInvocationContext.demandWithoutCaller(
                                scope,
                                "thread-launch",
                                threadId,
                                messageId,
                              ),
                            }
                          : { senderThreadId: caller.id }),
                        text: input.message ?? "",
                        attachments,
                        ...(input.outputSchema === undefined
                          ? {}
                          : { outputSchema: input.outputSchema }),
                      },
                    }),
                createdBy: "agent",
                creationSource: "mcp",
                ...(linkOrigin === undefined ? {} : { linkOrigin }),
                ...(delegatedFrom === undefined
                  ? {}
                  : {
                      delegatedFrom:
                        input.reviewHead === undefined
                          ? delegatedFrom
                          : { ...delegatedFrom, reviewHead: input.reviewHead },
                    }),
                ...(caller === undefined || delegatedFrom !== undefined
                  ? {}
                  : { launchedFrom: { threadId: caller.id } }),
                ...(caller !== undefined ||
                linkOrigin === undefined ||
                input.workflowRun === undefined
                  ? {}
                  : { workflowRun: input.workflowRun }),
                ...(tags.length === 0 ? {} : { tags }),
                ...(repoCapBypass === undefined ? {} : { repoCapBypass }),
                ...threadWork(input, caller),
                ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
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
                  if (error._tag === "ThreadLaunchError" && isAutoRouteUnavailable(error.cause)) {
                    return new OrchestratorMcpFailure({
                      code: "auto_mode_unavailable",
                      message: error.cause.detail,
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
              ),
          );
        });
        const result = !needsRepoSlot
          ? yield* performLaunch(undefined)
          : input.capExemption !== undefined
            ? yield* RepoConcurrencyAdmission.withRepoConcurrencySlot({
                admission: yield* Effect.serviceOption(
                  RepoConcurrencyAdmission.RepoConcurrencyAdmission,
                ),
                projectId,
                exempt: true,
                use: () => performLaunch(input.capExemption),
              })
            : yield* withRepoSlotOrUserRequest({
                admission: yield* Effect.serviceOption(
                  RepoConcurrencyAdmission.RepoConcurrencyAdmission,
                ),
                projections: yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
                projectId,
                ...(workspaceStrategy?.type === "existing_worktree"
                  ? { checkoutPath: workspaceStrategy.worktreePath }
                  : {}),
                caller,
                runId: caller?.activeRunId ?? null,
                use: performLaunch,
              });
        const thread = result.projection.thread;
        // A concurrent request can accept the key after the shell lookup.
        if (input.clientRequestId !== undefined)
          yield* checkKeyedLaunchTarget(context, limits, projectId, thread);
        const run = result.projection.runs.find((run) => run.userMessageId === messageId);
        if (caller !== undefined && thread.launchedFrom?.threadId === caller.id)
          yield* recordLaunchedThread(context, caller, {
            commandId,
            targetThreadId: thread.id,
            targetProjectId: thread.projectId,
            targetRunId: run?.id ?? null,
          });
        return {
          threadId: thread.id,
          link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
          projectId: thread.projectId,
          modelSelection: run?.modelSelection ?? thread.modelSelection,
          runId: run?.id ?? null,
          status: run?.status ?? null,
        };
      });
      return Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const commandId =
          input.clientRequestId === undefined
            ? yield* newCommandId()
            : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
        // Only the link's own session can preassign the thread, never a thread it launched.
        const delegatedFrom =
          scope.thread === undefined && linkOrigin !== undefined ? input.delegatedFrom : undefined;
        const threadId = ThreadId.make(
          delegatedFrom !== undefined && input.launchId !== undefined ? input.launchId : commandId,
        );
        const launchOnce = launch(commandId, threadId, delegatedFrom).pipe(
          Effect.tapError((failure) => releaseHere?.(failure) ?? Effect.void),
        );
        const scoped =
          input.scopeKey === undefined ? launchOnce : scopedLaunchGate(input.scopeKey, launchOnce);
        return yield* input.clientRequestId === undefined
          ? scoped
          : keyedLaunchGate(threadId, scoped);
      });
    },
    // The launched thread carries the caller's link, if it has one.
    "stamped",
  ),
  t3_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      // Identities are resolved: linked environments find this side's project by repository.
      const page = yield* projects
        .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(repositoryReadFailure));
      return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
    }),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      // Resolved like the list: a linked environment checks it holds the caller's repository.
      const result = yield* projects
        .getWithRepositoryIdentity(input.projectId)
        .pipe(Effect.mapError(repositoryReadFailure));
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
        const defaultModelSelection = yield* checkedDefaultModel(input.defaultModelSelection);
        if (workspaceRoot === undefined) {
          if (
            input.trackedFolders !== undefined ||
            input.scripts !== undefined ||
            input.createWorkspaceRootIfMissing !== undefined
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title and a default model; set scripts afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders
            .createNamedProject({
              name: input.title,
              ...(defaultModelSelection === undefined ? {} : { defaultModelSelection }),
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
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({
            ...input,
            ...(defaultModelSelection === undefined ? {} : { defaultModelSelection }),
            workspaceRoot,
            commandId,
            projectId: ProjectId.make(commandId),
          })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment(({ defaultModelSelection, ...input }) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const checked = yield* checkedDefaultModel(defaultModelSelection);
      const updated = yield* projects
        .update({
          ...input,
          ...(checked === undefined ? {} : { defaultModelSelection: checked }),
          commandId: yield* newCommandId(),
        })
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
