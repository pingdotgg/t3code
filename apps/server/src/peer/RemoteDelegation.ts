import {
  CommandId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  ProjectId,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { type ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import { cloneUrlForProtocol, cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { placementProfileOfTags } from "@t3tools/shared/placement";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";

import * as ToolFailures from "../mcp/ToolFailures.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import { type ProjectListRow, ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { stoppedRemoteWork } from "../orchestration-v2/remoteTaskWork.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { targetPinsRun } from "../placement/placementLaunch.ts";
import { forkParked } from "../serverActivation.ts";
import * as DelegatedWork from "./handoff/DelegatedWork.ts";
import { type NamedFile, withFiles, withPath } from "./handoff/TaskPaths.ts";
import * as LeastBusyMachine from "./LeastBusyMachine.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import {
  REMOTE_QUESTION_MESSAGE_PREFIX,
  remoteQuestionNotice,
  remoteQuestionPrefix,
} from "./remoteQuestion.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { isCallNotSent, PeerCallNotSent, PeerTransportFailure } from "./PeerMcpClient.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** An answer waits for its work at most this many tries, then comes without it. */
const COLLECT_MAX_RETRIES = 4;
const COLLECT_TIMEOUT = Duration.minutes(5);
/** A launch there answers before it prepares anything, so by then its reply is lost. */
const LAUNCH_TIMEOUT = Duration.minutes(2);
const STOP_UNRECORDED_TIMEOUT = Duration.seconds(30);
/** Auto sends no more tasks to a machine for this long after one failed there. */
const FAILED_THERE_MS = 30 * 60_000;
/** A machine Auto picked that is not ready by then leaves the task here. */
const PLACED_PREPARE_TIMEOUT = Duration.seconds(60);
/** How many choices of Auto are kept for a caller that repeats its request, beside unsure launches. */
const MAX_REMEMBERED_PLACEMENTS = 200;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/** What a task Auto places would run here, and so runs there. */
interface PlacedRun {
  readonly runs:
    | { readonly placementProfile: string }
    | { readonly modelSelection: ModelSelection };
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The checkout here its task was written for, when it does not ask for one of its own. */
  readonly copyOf?: DelegatedWork.CopiedCheckout | undefined;
}

interface PreparedCheckout {
  readonly branch: ReturnType<typeof DelegatedWork.delegatedBranch>;
  readonly worktreePath: string;
  readonly commit: string;
  /** Where the files sent along lie. */
  readonly filesPath: string | undefined;
}

type LaunchInput = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;

/** A launch as it would run here: the project is this machine's, the rest holds on any. */
type ThreadToPlace = Omit<LaunchInput, "environmentId"> & {
  readonly projectId: ProjectId;
  readonly message: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
};

/** Stands for the No project of a machine, which only a launch there resolves. */
const NO_PROJECT = ProjectId.make("no-project");

type RemoteTarget = NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
  readonly environmentId: EnvironmentId;
};

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    /** The task an earlier call with this `clientRequestId` started in a linked environment. */
    readonly accepted: (
      scope: ThreadScope,
      clientRequestId: string | undefined,
    ) => Effect.Effect<{ readonly taskId: NodeId } | null>;
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & { readonly target: RemoteTarget },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * Runs a task on the least busy linked machine when Auto is on, or returns null, with nothing
     * started, when it should run here. One without its own worktree gets a copy of this thread's
     * checkout there, and stays when a copy would lack something.
     */
    readonly delegateToLeastBusy: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput,
      run: PlacedRun,
    ) => Effect.Effect<{ readonly taskId: NodeId } | null, OrchestratorMcpFailure>;
    /**
     * Launches a top-level thread on the least busy linked machine. Otherwise nothing is started:
     * "here" when Auto picked this machine, null when it has no say in where the thread runs.
     */
    readonly launchOnLeastBusy: (
      scope: ThreadScope,
      input: ThreadToPlace,
    ) => Effect.Effect<
      | (Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch> & {
          readonly environmentId: EnvironmentId;
        })
      | "here"
      | null,
      OrchestratorMcpFailure
    >;
    /**
     * The machine Auto picks for a thread an outside client then launches there itself, null when
     * Auto has no say in it. Without a project the thread runs in No project.
     */
    readonly placeForClient: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly projectId: ProjectId | undefined;
        readonly message: string;
        readonly runs: PlacedRun["runs"];
      },
    ) => Effect.Effect<{
      readonly environmentId: EnvironmentId;
      /** The linked machine's name, absent for this one. */
      readonly label?: string;
      /** The project's id there. */
      readonly projectId?: ProjectId;
    } | null>;
    /**
     * Records a new task when a send, or an answer to a question (`answeredRequestId`), started
     * or queued a run on the thread of one of this thread's finished tasks, as a follow-up to a
     * child here does. Anything else is returned as it came. So is an answer to a question of a
     * task that is still open, since that task waits for the answer's run too.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId"> & {
        readonly answeredRequestId?: RuntimeRequestId;
      },
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

/** Failures that leave a thread possibly running there; after any other launch failure none is. */
const mayHaveLaunched = (error: OrchestratorMcpFailure) =>
  error.code === "orchestration_error" && !isCallNotSent(error);

const remoteDelegateCommandId = (scope: ThreadScope, key: string) =>
  CommandId.make(
    `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
  );

/** The same for a repeated request, so it finds the checkout the first one prepared. */
const workIdFor = (scope: ThreadScope, key: string) =>
  canonicalJsonDigest([scope.environmentId, remoteDelegateCommandId(scope, key)]);

const make = Effect.gen(function* () {
  const chooseLeastBusy = yield* LeastBusyMachine.make;
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const delegatedWork = yield* DelegatedWork.DelegatedWork;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const resultLocks = yield* KeyedLock.make<string>();
  // Two calls with one `clientRequestId` would each start a task before either is recorded.
  const starting = yield* KeyedLock.make<CommandId>();

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The parent's project here with the repository its copies on other machines are found by. */
  const repositoryHere = Effect.fn("RemoteDelegation.repositoryHere")(function* (
    parentProjectId: ProjectId,
  ) {
    const project = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const identity =
      project === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(project.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    if (project === undefined || identity === null) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    return { project, identity };
  });

  const projectsThere = Effect.fn("RemoteDelegation.projectsThere")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    identity: RepositoryIdentity,
  ) {
    const rows: Array<ProjectListRow> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      rows.push(...listed.projects);
      cursor = listed.nextCursor;
    }
    return projectsWithRepository(rows, identity);
  });

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const { identity } = yield* repositoryHere(parentProjectId);
    const matches = yield* projectsThere(scope, environmentId, identity);
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${repositoryGroupingKeyOf(identity)}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const newWorkId = random.uuidV4().pipe(Effect.map((id) => id.replaceAll("-", "")));

  /** Where a thread's agent works here, or undefined when its project is gone. */
  const checkoutOf = (
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "worktreePath" | "projectId">,
  ) =>
    thread.worktreePath !== null
      ? Effect.succeed(thread.worktreePath)
      : projects.getById(thread.projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        );

  /**
   * A checkout there on the commit this thread's checkout is on, as a task with its own
   * worktree gets here. Undefined when the other side is too old, or runs another repository:
   * the task then starts from the default branch there.
   */
  const prepareCheckout = Effect.fn("RemoteDelegation.prepareCheckout")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    parent: Pick<OrchestrationV2ThreadProjection["thread"], "worktreePath" | "projectId">,
    workId: string,
    copyOf: DelegatedWork.CopiedCheckout | undefined,
    files: ReadonlyArray<NamedFile>,
  ) {
    const supported = yield* links.resolve(environmentId).pipe(
      Effect.map((peer) => peer.capabilities.delegatedWork === true),
      Effect.mapError(
        (error) => new PeerCallNotSent({ code: "orchestration_error", message: error.message }),
      ),
    );
    const cwd = supported ? (copyOf?.cwd ?? (yield* checkoutOf(parent))) : undefined;
    if (cwd === undefined) return undefined;
    const bundle = yield* delegatedWork.send(scope, environmentId, {
      cwd,
      workId,
      uncommitted: copyOf !== undefined,
    });
    const { worktreePath, filesPath } = yield* forwarding.call(
      scope,
      ProjectToolkit.tools.t3_delegated_work,
      environmentId,
      {
        action: "prepare",
        projectId,
        workId,
        bundle,
        ...(files.length === 0
          ? {}
          : { files: yield* delegatedWork.sendFiles(scope, environmentId, { files, workId }) }),
      },
    );
    // An older server leaves the files out without a word.
    return worktreePath === undefined || (files.length > 0 && filesPath === undefined)
      ? undefined
      : {
          branch: DelegatedWork.delegatedBranch(workId),
          worktreePath,
          commit: bundle.tip,
          filesPath,
        };
  });

  /**
   * Removes what `prepareCheckout` made there. The other side keeps one a thread works in. A
   * retry could reuse it, so this waits a moment, but not for a machine that does not answer.
   */
  const discardCheckout = (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    workId: string,
  ) =>
    forwarding
      .call(scope, ProjectToolkit.tools.t3_delegated_work, environmentId, {
        action: "discard",
        projectId,
        workId,
      })
      .pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(followers),
        Effect.flatMap(Fiber.join),
        Effect.timeoutOption(Duration.seconds(5)),
        Effect.asVoid,
      );

  /**
   * Brings the commits of a task's thread there onto its branch here, and says so for the
   * agent. Work that does not come over stays there and is named: the answer never waits for it
   * longer than a few tries.
   */
  const bringWorkBack = Effect.fn("RemoteDelegation.bringWorkBack")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId,
    parent: Pick<OrchestrationV2ThreadProjection["thread"], "worktreePath" | "projectId">,
  ) {
    if (remote.returnBranch === undefined) return undefined;
    const cwd = yield* checkoutOf(parent);
    const workId = DelegatedWork.workIdOf(remote.returnBranch);
    const failed = (message: string) =>
      new OrchestratorMcpFailure({ code: "orchestration_error", message });
    return yield* Effect.gen(function* () {
      if (cwd === undefined) return yield* failed("This thread's project could not be read.");
      const { work } = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_delegated_work,
        remote.environmentId,
        { action: "collect", threadId: remote.threadId, runId, workId },
      );
      if (work === undefined) return yield* failed("It offered no work.");
      const { branch, uncommitted } = yield* delegatedWork
        .receive(remote.environmentId, { cwd, workId, work })
        .pipe(
          Effect.ensuring(
            forwarding
              .call(scope, AttachmentToolkit.tools.t3_attachment_discard, remote.environmentId, {
                attachmentId: work.attachmentId,
              })
              .pipe(Effect.ignore, Effect.forkIn(followers)),
          ),
        );
      if (branch === null) return undefined;
      return `Its work is on the local branch ${branch}, not merged.${
        uncommitted ? " The last commit there holds what it left uncommitted." : ""
      }`;
    }).pipe(
      Effect.retry({
        schedule: followRetry,
        times: COLLECT_MAX_RETRIES,
        while: (error) => error.code === "orchestration_error",
      }),
      Effect.timeoutOrElse({
        duration: COLLECT_TIMEOUT,
        orElse: () => Effect.fail(failed("The transfer took too long.")),
      }),
      Effect.catch((error) =>
        Effect.succeed(
          `Its work was not brought here and is still in ${remote.label}, in the checkout of thread ${remote.threadId}: ${error.message}`,
        ),
      ),
    );
  });

  /** The model a task there runs without a profile: the target's, else this thread's. */
  const remoteModelSelection = Effect.fn("RemoteDelegation.remoteModelSelection")(function* (
    scope: ThreadScope,
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "modelSelection" | "runtimeMode">,
    target: RemoteTarget,
  ) {
    // The provider and model inherit as they do for a task here. Another
    // provider there has no model to inherit, so the caller names one.
    const inherited = thread.modelSelection;
    const instanceId =
      target.driverKind === undefined
        ? (target.providerInstanceId ?? inherited.instanceId)
        : yield* resolveRemoteInstance(scope, target.environmentId, {
            driverKind: target.driverKind,
            providerInstanceId: target.providerInstanceId,
            inheritedInstanceId: inherited.instanceId,
          });
    const model =
      target.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
    if (model === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.model from orchestrator_capabilities with this environmentId.",
      });
    }
    const inheritedOptions =
      instanceId === inherited.instanceId && model === inherited.model
        ? // Unset here stays unset there, where omitted options mean the ones saved there.
          (inherited.options ?? [])
        : undefined;
    // Only full access may pick an agent's own mode there, and the other side cannot see
    // that this thread already runs in one. Below that the task starts in the agent's default.
    const options =
      target.options ??
      (inheritedOptions === undefined ||
      (thread.runtimeMode === "full-access" &&
        (yield* links.get(target.environmentId).pipe(
          Effect.map((link) => Option.getOrUndefined(link)?.access === "full-access"),
          Effect.orElseSucceed(() => false),
        )))
        ? inheritedOptions
        : withoutAgentModePicks(
            inheritedOptions,
            providerOptionDescriptors(
              (yield* providerRegistry.getProviders).find(
                (provider) => provider.instanceId === instanceId,
              ),
            ),
          ));
    return { instanceId, model, ...(options === undefined ? {} : { options }) };
  });

  /** The profile a task there joins when it names nothing: this thread's, if that machine has it. */
  const inheritedProfile = Effect.fn("RemoteDelegation.inheritedProfile")(function* (
    scope: ThreadScope,
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "tags">,
    target: RemoteTarget,
  ) {
    const profileId = placementProfileOfTags(thread.tags);
    // A launch there takes a profile or a model with options, so options keep this thread's model.
    if (profileId === null || targetPinsRun(target) || target.options !== undefined) {
      return undefined;
    }
    const { placement } = yield* forwarding.call(
      scope,
      RemoteCapabilitiesTool,
      target.environmentId,
      {},
    );
    return placement?.profiles.find((profile) => profile.id === profileId)?.id;
  });

  /** Everything a launch there needs. No thread has started when this fails. */
  const prepareLaunch = Effect.fn("RemoteDelegation.prepareLaunch")(function* (
    scope: ThreadScope,
    input: OrchestratorMcpDelegateTaskInput & { readonly target: RemoteTarget },
    key: string,
    /** Set when Auto picked the machine: the task starts from this thread's commit or not there. */
    placed?: PlacedRun & {
      readonly projectId: ProjectId;
      readonly files: ReadonlyArray<NamedFile>;
      readonly checkout?: PreparedCheckout | undefined;
    },
  ) {
    const parent = yield* threads
      .getThreadRecords(scope.thread.threadId, ["runs"], {
        runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
      })
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; any failed read is reported as thread not found
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The calling thread was not found.",
            }),
        ),
      );
    const parentRun = parent.runs
      .filter(ThreadManagement.isActiveRun)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    if (
      parentRun === undefined ||
      parentRun.rootNodeId === null ||
      parentRun.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "Delegated tasks require an active run owned by this MCP provider session.",
      });
    }
    const { target } = input;
    // A profile is resolved there, by the scheduler that places and later moves the
    // thread: its accounts and their state are that environment's, not this one's.
    const placementProfile =
      input.placementProfile === ""
        ? undefined
        : (input.placementProfile ??
          (placed === undefined
            ? yield* inheritedProfile(scope, parent.thread, target)
            : undefined));
    if (placed === undefined && placementProfile !== undefined && targetPinsRun(target)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Pass `placementProfile` or `target.model`, not both: a profile picks the model, a target pins one.",
      });
    }
    // A launch there takes a profile without options, so they would be lost.
    if (placed === undefined && placementProfile !== undefined && target.options !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Pass `placementProfile` or `target.options`, not both, for a task on another machine: options cannot go with a profile there. Leave the options out, or leave the profile out and pass `target.providerInstanceId` and `target.model` with them.",
      });
    }
    const runs =
      placed?.runs ??
      (placementProfile === undefined
        ? { modelSelection: yield* remoteModelSelection(scope, parent.thread, target) }
        : { placementProfile });
    // Modes asked for are checked against this thread. Omitted ones are left
    // to the other side, which inherits this thread's modes capped by the
    // link's access, so a narrower link still takes the task.
    const runtimeMode =
      placed?.runtimeMode ??
      (input.runtimeMode === undefined || input.runtimeMode === "inherit"
        ? undefined
        : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode));
    const interactionMode =
      placed?.interactionMode ??
      (input.interactionMode === undefined || input.interactionMode === "inherit"
        ? undefined
        : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode));
    const projectId =
      placed?.projectId ??
      (yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      ));
    const title = input.title ?? parent.thread.title;
    const workId = workIdFor(scope, key);
    // Another project there may hold another repository, which the commit here is not part of.
    const checkout =
      input.isolation === "worktree" && target.projectId === undefined
        ? (placed?.checkout ??
          (yield* prepareCheckout(
            scope,
            target.environmentId,
            projectId,
            parent.thread,
            workId,
            placed?.copyOf,
            placed?.files ?? [],
          )))
        : undefined;
    if (placed !== undefined && checkout === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "That machine cannot start from this thread's commit, with the files it names.",
      });
    }
    return {
      parent: parent.thread,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId,
      projectId,
      title,
      runs,
      runtimeMode,
      interactionMode,
      checkout,
      copyOf: placed?.copyOf,
      files: placed?.files ?? [],
    };
  });

  /**
   * Launches what `prepareLaunch` made ready, records the task here and follows it. A caller
   * that goes away in between must not leave a thread there that nothing here knows of.
   */
  const launchPrepared = Effect.fn("RemoteDelegation.launchPrepared")(function* (
    scope: ThreadScope,
    input: OrchestratorMcpDelegateTaskInput & { readonly target: RemoteTarget },
    // One key for the launch there and the record here, so a retry finds both.
    // Both are scoped to the provider session, as every key a caller passes is:
    // the forwarder scopes the launch's, and the record's names it.
    key: string,
    {
      parent,
      parentRunId,
      parentNodeId,
      projectId,
      title,
      runs,
      runtimeMode,
      interactionMode,
      checkout,
      copyOf,
      files,
    }: Effect.Success<ReturnType<typeof prepareLaunch>>,
  ) {
    const { target } = input;
    const task = taskPrompt(input);
    const placeOf = (file: NamedFile, index: number) =>
      `${checkout?.filesPath}/${DelegatedWork.sentFilePath(file, index)}`;
    const notes =
      checkout === undefined
        ? []
        : [
            ...(copyOf === undefined
              ? []
              : [
                  `You work in a copy of its checkout: HEAD is ${
                    copyOf.branch === null ? "its commit" : `its branch ${copyOf.branch}`
                  }, with what was not committed yet, and its other local branches are not here. Name files relative to the repository root.`,
                ]),
            ...(files.length === 0
              ? []
              : [
                  `You have copies of the files its task names: ${files
                    .map((file, index) => `${file.path} is ${placeOf(file, index)}`)
                    .join(", ")}. They may still name the old paths.`,
                ]),
          ];
    const placedTask =
      checkout === undefined
        ? task
        : withFiles(
            copyOf === undefined ? task : withPath(task, copyOf.cwd, checkout.worktreePath),
            files,
            placeOf,
          );
    const commandId = remoteDelegateCommandId(scope, key);
    const launched = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_thread_launch, target.environmentId, {
        projectId,
        title,
        ...runs,
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        ...(interactionMode === undefined ? {} : { interactionMode }),
        // Without a checkout prepared there, a worktree branches from the peer project's default
        // branch, fetching only its configured remote. Shared is explicit so the peer's own
        // new-thread default (possibly worktree) does not apply.
        workspaceStrategy:
          checkout !== undefined
            ? {
                type: "existing_worktree" as const,
                worktreePath: checkout.worktreePath,
                branch: checkout.branch,
              }
            : input.isolation === "worktree"
              ? { type: "worktree" as const, startFromOrigin: true }
              : { type: "root" as const },
        message:
          notes.length === 0
            ? placedTask
            : `${placedTask}\n\n(You are on another machine than the agent that wrote this. ${notes.join(" ")} Nothing you change in a copy comes back, so put it in your answer.)`,
        // Not the key itself, which with a prefix could be longer than one may be.
        clientRequestId: `delegate:${workIdFor(scope, key)}`,
        // The thread there shows it is this thread's subagent, with a way back.
        delegatedFrom: {
          environmentId: hereId,
          threadId: parent.id,
          title: parent.title,
        },
      })
      .pipe(
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: LAUNCH_TIMEOUT,
          orElse: () => Effect.fail(PeerTransportFailure.from({ kind: "replyLost" })),
        }),
        Effect.catchIf(
          (error) =>
            input.isolation === "worktree" &&
            error.code === "invalid_request" &&
            error.message.includes("baseRef"),
          () =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                'This linked environment does not yet support isolation "worktree" on delegate_task. Update the peer, omit isolation, or use t3_thread_launch with environmentId and an explicit workspaceStrategy.baseRef.',
            }),
        ),
      );
    const link = yield* links.get(target.environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const label = link?.label ?? target.environmentId;
    const remoteChild: OrchestrationV2RemoteTaskChild = {
      environmentId: target.environmentId,
      threadId: launched.threadId,
      label,
      title,
      ...(checkout === undefined
        ? {}
        : {
            placement: `It runs on ${label}, in a checkout of your commit ${checkout.commit.slice(0, 7)}, which went along with all unpushed ones${
              copyOf === undefined ? "" : " and your uncommitted edits"
            }. It needs no patch.${
              files.length === 0
                ? ""
                : " The files its task names went along as copies: what it changes in them stays there."
            }`,
          }),
      // A copy's changes are the parent's own uncommitted ones.
      ...(checkout === undefined || copyOf !== undefined ? {} : { returnBranch: checkout.branch }),
      ...(launched.runId === null ? {} : { runId: launched.runId }),
    };
    const recorded = yield* threads
      .dispatch({
        type: "delegated_task.remote.request",
        commandId,
        parentThreadId: scope.thread.threadId,
        parentRunId,
        parentNodeId,
        task,
        ...(input.title === undefined ? {} : { title: input.title }),
        // The driver runs there; this side only labels the task with it.
        driver: ProviderDriverKind.make("remote"),
        modelSelection: launched.modelSelection,
        remoteChild,
        completionWake: input.mode === "wait" ? "settled_only" : "always",
      })
      .pipe(
        // The cause goes to the log; the caller learns only that recording failed.
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.record-failed", {
            parentThreadId: scope.thread.threadId,
            cause,
          }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the delegated task.",
            }),
        ),
        // Nothing here follows a thread the task was never recorded for, so stop it there.
        // A crash between the launch and this record still leaves it running there
        // until a retry with the same clientRequestId records it.
        Effect.tapError(() =>
          stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
            Effect.interruptible,
            Effect.timeout(STOP_UNRECORDED_TIMEOUT),
            Effect.tapError(() =>
              Effect.logWarning("remote-delegation.unrecorded-thread-may-run", {
                environmentId: target.environmentId,
                threadId: launched.threadId,
              }),
            ),
            Effect.ignoreCause({ log: true }),
          ),
        ),
      );
    const taskEvent = recorded.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated",
    );
    const taskId =
      taskEvent?.event.type === "subagent.updated"
        ? taskEvent.event.payload.id
        : // A replayed request recorded the task the first time.
          yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
            Effect.map(
              ({ subagents }) =>
                subagents.find((task) => task.remoteChild?.threadId === launched.threadId)?.id,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    if (taskId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The delegated task was not recorded.",
      });
    }
    yield* followOne(scope.thread.threadId, taskId).pipe(Effect.forkIn(followers));
    return { taskId };
  }, Effect.uninterruptible);

  const accepted: RemoteDelegation["Service"]["accepted"] = Effect.fn("RemoteDelegation.accepted")(
    function* (scope, clientRequestId) {
      if (clientRequestId === undefined) return null;
      const commandId = remoteDelegateCommandId(scope, clientRequestId);
      // A rejected request made no task; repeating it hears the rejection again.
      return (yield* threads.hasAcceptedReceipt(commandId))
        ? { taskId: IdAllocator.derive.delegatedTaskNode({ commandId }) }
        : null;
    },
  );

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      return yield* starting.withLock(
        remoteDelegateCommandId(scope, key),
        Effect.gen(function* () {
          const before = yield* accepted(scope, input.clientRequestId);
          if (before !== null) return before;
          const prepared = yield* prepareLaunch(scope, input, key);
          return yield* launchPrepared(scope, input, key, prepared).pipe(
            Effect.tapError((error) =>
              prepared.checkout === undefined || mayHaveLaunched(error)
                ? Effect.void
                : discardCheckout(
                    scope,
                    input.target.environmentId,
                    prepared.projectId,
                    workIdFor(scope, key),
                  ),
            ),
          );
        }),
      );
    },
  );

  /** Whether the environment can start a task the way it would run here now. */
  const canRunThere = Effect.fn("RemoteDelegation.canRunThere")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    runs: PlacedRun["runs"],
  ) {
    const { providers, placement } = yield* forwarding.call(
      scope,
      RemoteCapabilitiesTool,
      environmentId,
      "modelSelection" in runs ? { search: runs.modelSelection.model } : {},
    );
    return "modelSelection" in runs
      ? providers.some(
          (provider) =>
            provider.providerInstanceId === runs.modelSelection.instanceId &&
            provider.canRunChildTask &&
            provider.models.some((model) => model.id === runs.modelSelection.model),
        )
      : placement?.profiles.some(
          (profile) => profile.id === runs.placementProfile && profile.next !== null,
        ) === true;
  });

  /**
   * Where Auto put the tasks of recent requests, null for here. A caller that lost the reply
   * repeats its request, and the choice may fall elsewhere by then. `launching` marks one whose
   * launch may have reached that machine, so the task cannot run anywhere else; it has the
   * `checkout` it was launched with.
   */
  const placements = new Map<
    CommandId,
    {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly copyOf: DelegatedWork.CopiedCheckout | undefined;
      readonly files: ReadonlyArray<NamedFile>;
      readonly release: Effect.Effect<void>;
      checkout: PreparedCheckout | undefined;
      launching: boolean;
    } | null
  >();

  /** When each project was last sent to each machine, so tasks starting together send it once. */
  const broughtAt = new Map<string, number>();

  /** Clones the parent's project where it is missing. That can take longer than a task should wait. */
  const bringProject = Effect.fn("RemoteDelegation.bringProject")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    clones: LeastBusyMachine.Clones,
  ) {
    const { project, identity } = yield* repositoryHere(parentProjectId);
    // One in a folder of its repository would open at the repository's top there.
    if (project.workspaceRoot.startsWith(`${identity.rootPath}/`)) return;
    const place = `${environmentId} ${repositoryGroupingKeyOf(identity)}`;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (now - (broughtAt.get(place) ?? -FAILED_THERE_MS) < FAILED_THERE_MS) return;
    broughtAt.set(place, now);
    const url = identity.origin?.remoteUrl ?? identity.locator.remoteUrl;
    const folder =
      (clones.byHostAndOwner ? cloneUrlRepositoryPath(url) : null) ??
      url.replace(/(?:\.git)?\/*$/, "").replace(/^.*[/\\:]/, "");
    const { cwd } = yield* forwarding.call(
      scope,
      ProjectToolkit.tools.t3_project_clone,
      environmentId,
      {
        remoteUrl: cloneUrlForProtocol(url, "ssh") ?? url,
        destinationPath: `${clones.directory.replace(/[\\/]+$/, "")}/${folder}`,
      },
    );
    yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_create, environmentId, {
      title: project.title,
      workspaceRoot: cwd,
    });
  });

  /** When a task last failed on each machine, as one whose setup or account is broken fails them all. */
  const failedThere = new Map<EnvironmentId, number>();

  const remember = (
    commandId: CommandId,
    /** Without the caller's own key, no request repeats this one. */
    clientRequestId: string | undefined,
    placed: (ReturnType<typeof placements.get> & {}) | null,
  ) => {
    if (clientRequestId === undefined) return;
    placements.delete(commandId);
    placements.set(commandId, placed);
    if (placements.size <= MAX_REMEMBERED_PLACEMENTS) return;
    for (const [oldest, kept] of placements) {
      if (kept?.launching === true) continue;
      placements.delete(oldest);
      return;
    }
  };

  /**
   * The least busy machine that can run `task` in this project, as `LeastBusyMachine` returns it.
   * Without one it runs in No project, which every machine has.
   */
  const chooseFor = (
    scope: McpInvocationContext.McpInvocationScope,
    parentProjectId: ProjectId | undefined,
    task: string,
    runs: PlacedRun["runs"],
  ) =>
    chooseLeastBusy(
      scope,
      task,
      Effect.fnUntraced(function* (environmentId) {
        const failed = failedThere.get(environmentId);
        if (
          failed !== undefined &&
          DateTime.toEpochMillis(yield* DateTime.now) - failed < FAILED_THERE_MS
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: "A task failed there a short while ago.",
          });
        }
        const [matches, canRun] = yield* Effect.all(
          [
            parentProjectId === undefined
              ? Effect.succeed([{ id: NO_PROJECT }])
              : repositoryHere(parentProjectId).pipe(
                  Effect.flatMap(({ identity }) =>
                    projectsThere(scope, environmentId, identity).pipe(
                      // A launch starts from the remote's branch, which another fork has its own of.
                      Effect.map((found) =>
                        found.filter(
                          ({ repositoryIdentity }) =>
                            repositoryIdentity != null &&
                            repositoryGroupingKeyOf(repositoryIdentity) ===
                              repositoryGroupingKeyOf(identity),
                        ),
                      ),
                    ),
                  ),
                ),
            canRunThere(scope, environmentId, runs),
          ],
          { concurrency: "unbounded" },
        );
        if (matches.length > 1) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Several projects there have this repository.",
          });
        }
        if (canRun) return matches[0]?.id ?? null;
        return yield* new OrchestratorMcpFailure({
          code: "provider_unavailable",
          message: "It cannot run this task's model or profile.",
        });
      }),
      (environmentId, clones) =>
        parentProjectId === undefined
          ? Effect.void
          : bringProject(scope, environmentId, parentProjectId, clones).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Auto could not bring a project to a linked machine", {
                  environmentId,
                  reason: error.message,
                }),
              ),
              Effect.forkIn(followers),
              Effect.asVoid,
            ),
    );

  const placeForClient: RemoteDelegation["Service"]["placeForClient"] = Effect.fn(
    "RemoteDelegation.placeForClient",
  )(function* (scope, { projectId, message, runs }) {
    const chosen = yield* chooseFor(scope, projectId, message, runs);
    if (chosen === null) return null;
    if (chosen === undefined) return { environmentId: scope.environmentId };
    const link = (yield* links.names.pipe(Effect.orElseSucceed(() => []))).find(
      (candidate) => candidate.environmentId === chosen.environmentId,
    );
    return {
      environmentId: chosen.environmentId,
      ...(link === undefined ? {} : { label: link.label }),
      ...(projectId === undefined ? {} : { projectId: chosen.projectId }),
    };
  });

  const delegateToLeastBusy: RemoteDelegation["Service"]["delegateToLeastBusy"] = Effect.fn(
    "RemoteDelegation.delegateToLeastBusy",
  )(function* (scope, input, run) {
    const key = input.clientRequestId ?? (yield* random.uuidV4());
    const commandId = remoteDelegateCommandId(scope, key);
    const choose = Effect.gen(function* () {
      // Below full access the subagent stops for approvals, which are not shown here.
      if (run.runtimeMode !== "full-access") return null;
      const { thread } = yield* threads
        .getThreadRecords(scope.thread.threadId, [])
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "thread_not_found", message: error.message }),
          ),
        );
      const task = taskPrompt(input);
      const copyOf = run.copyOf && (yield* delegatedWork.checkoutNamedIn(run.copyOf, task));
      const named = yield* delegatedWork.filesNamedIn(task, copyOf?.cwd);
      if (named === undefined) return null;
      const { files, said } = named;
      const chosen = yield* chooseFor(
        scope,
        thread.projectId,
        withFiles(copyOf === undefined ? said : withPath(said, copyOf.cwd, "."), files, () => "."),
        run.runs,
      );
      if (chosen == null) return null;
      if (copyOf !== undefined && !(yield* delegatedWork.copySuffices(copyOf.cwd, said))) {
        yield* chosen.release;
        return null;
      }
      return { ...chosen, copyOf, files, checkout: undefined, launching: false };
    });
    return yield* starting.withLock(
      commandId,
      Effect.gen(function* () {
        const before = yield* accepted(scope, input.clientRequestId);
        if (before !== null) return before;
        const known = placements.get(commandId);
        const placed = known === undefined ? yield* choose : known;
        remember(commandId, input.clientRequestId, placed);
        if (placed === null) return null;
        const { environmentId, projectId, copyOf, files } = placed;
        const request = { ...input, isolation: "worktree" as const, target: { environmentId } };
        const runHere = Effect.fnUntraced(function* (reason: string) {
          yield* Effect.logWarning("A subagent runs here: the least busy machine did not take it", {
            environmentId,
            reason,
          });
          yield* placed.release;
          yield* discardCheckout(scope, environmentId, projectId, workIdFor(scope, key));
          remember(commandId, input.clientRequestId, null);
          return null;
        });
        const prepared = yield* prepareLaunch(scope, request, key, {
          ...run,
          copyOf,
          files,
          checkout: placed.checkout,
          projectId,
        }).pipe(Effect.timeout(PLACED_PREPARE_TIMEOUT), Effect.result);
        if (Result.isFailure(prepared)) {
          const error = prepared.failure;
          if (!placed.launching) return yield* runHere(error.message);
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The task may already run in a linked environment, and asking there again failed: ${error.message}`,
          });
        }
        const launchedBefore = placed.launching;
        placed.launching = true;
        placed.checkout = prepared.success.checkout;
        return yield* launchPrepared(scope, request, key, prepared.success).pipe(
          Effect.tap(() => {
            // It counts among the working threads there from now on, and its receipt answers a retry.
            placements.delete(commandId);
            return placed.release;
          }),
          Effect.catchIf(
            (error) => !launchedBefore && !mayHaveLaunched(error),
            (error) => runHere(error.message),
          ),
        );
      }),
    );
  });

  const launchOnLeastBusy: RemoteDelegation["Service"]["launchOnLeastBusy"] = Effect.fn(
    "RemoteDelegation.launchOnLeastBusy",
  )(function* (scope, input) {
    // Below full access the thread stops for approvals; there, no one may be watching for them.
    if (input.runtimeMode !== "full-access") return null;
    const clientRequestId = input.clientRequestId ?? (yield* random.uuidV4());
    // Apart from a task's, which may use the same key.
    const commandId = CommandId.make(`${remoteDelegateCommandId(scope, clientRequestId)}:launch`);
    return yield* starting.withLock(
      commandId,
      Effect.gen(function* () {
        const known = placements.get(commandId);
        const chosen =
          known === undefined
            ? yield* chooseFor(
                scope,
                input.projectId,
                input.message,
                input.placementProfile === undefined
                  ? { modelSelection: input.modelSelection }
                  : { placementProfile: input.placementProfile },
              )
            : known;
        if (known === undefined && chosen === null) return null;
        const placed = chosen
          ? { copyOf: undefined, files: [], checkout: undefined, launching: false, ...chosen }
          : null;
        remember(commandId, input.clientRequestId, placed);
        if (placed === null) return "here";
        const { environmentId, projectId } = placed;
        const { modelSelection, ...request } = input;
        placed.launching = true;
        return yield* forwarding
          .call(scope, ProjectToolkit.tools.t3_thread_launch, environmentId, {
            ...request,
            ...(input.placementProfile === undefined ? { modelSelection } : {}),
            projectId,
            clientRequestId,
          })
          .pipe(
            Effect.timeoutOrElse({
              duration: LAUNCH_TIMEOUT,
              orElse: () => Effect.fail(PeerTransportFailure.from({ kind: "replyLost" })),
            }),
            Effect.map((launched) => ({ ...launched, environmentId })),
            Effect.tap(() => {
              // Repeating the request there finds the same thread.
              placed.launching = false;
              return placed.release;
            }),
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                // From the first request that may have arrived, the thread can be there.
                if (known !== undefined || mayHaveLaunched(error)) {
                  return yield* new OrchestratorMcpFailure({
                    code: error.code,
                    message: `${error.message} Auto picked environment ${environmentId} for this thread: pass that environmentId to look for it there.`,
                  });
                }
                yield* Effect.logWarning(
                  "A thread starts here: the least busy machine did not take it",
                  { environmentId, reason: error.message },
                );
                yield* placed.release;
                remember(commandId, input.clientRequestId, null);
                return "here" as const;
              }),
            ),
          );
      }),
    );
  });

  const trackRun: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.trackRun")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const { answeredRequestId } = request;
      const unrecorded = Effect.fnUntraced(function* (cause: unknown) {
        yield* Effect.logWarning("remote-delegation.followup-record-failed", {
          parentThreadId,
          cause,
        });
        return yield* ToolFailures.orchestrationFailure(
          "follow_up",
          request.clientRequestId === undefined
            ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
            : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
        );
      });
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
          includeLatestExecutedRun: true,
        })
        .pipe(
          Effect.catch((cause) =>
            answeredRequestId === undefined ? Effect.undefined : unrecorded(cause),
          ),
        );
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const there = parent?.subagents.filter(isThere) ?? [];
      if (answeredRequestId !== undefined) {
        // That run is already a task, or already gave one its result.
        const taken = there.flatMap((task) => [task.remoteResultRunId, task.remoteChild?.runId]);
        if (taken.includes(sent.runId)) return sent;
        const open = there.filter((task) => task.result === null);
        if (
          open.length > 0 &&
          !there.some((task) => task.openQuestionRequestIds?.includes(answeredRequestId))
        ) {
          // An open task waits for the run that answers its question, unless its wait there ended
          // just before the answer. Its follower knows which once the task ends here.
          const record = resultLocks.withLock(
            canonicalJsonDigest([parentThreadId, environmentId, sent.threadId, sent.runId]),
            Effect.suspend(() => trackRun(scope, environmentId, request, sent)),
          );
          for (const { id } of open) {
            lateAnswers.push({ taskId: id, answeredRequestId, record });
            yield* followOne(parentThreadId, id).pipe(Effect.forkIn(followers));
          }
          return sent;
        }
      }
      const finished = there.find((task) => task.result !== null);
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      // A refused command id stays refused, so each try to record an answer has its own.
      const attempt = answeredRequestId === undefined ? "" : `:${yield* random.uuidV4()}`;
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}${attempt}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: { instanceId: finished.providerInstanceId, model: finished.model },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            // Each task's work has a branch of its own, so an earlier one can be merged meanwhile.
            ...(finished.remoteChild.returnBranch === undefined
              ? {}
              : { returnBranch: DelegatedWork.delegatedBranch(yield* newWorkId) }),
            runId: sent.runId,
          },
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(Effect.catch(unrecorded));
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
      return { ...sent, taskId };
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      const record = trackRun(scope, environmentId, request, sent);
      // An answer cannot be sent again, so retry in case the parent's run ended just now.
      return yield* request.answeredRequestId === undefined
        ? record
        : Effect.retry(record, { times: 2 });
    },
  );

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    answer?: {
      readonly runId: RunId;
      readonly executedModel: string | undefined;
      readonly openQuestionRequestIds: ReadonlyArray<RuntimeRequestId>;
    },
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(answer === undefined ? {} : { remoteResultRunId: answer.runId }),
        ...(answer?.executedModel === undefined ? {} : { executedModel: answer.executedModel }),
        ...(answer === undefined || answer.openQuestionRequestIds.length === 0
          ? {}
          : { openQuestionRequestIds: answer.openQuestionRequestIds }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        stop: true,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);

  /**
   * Stops the task there. A follow-up whose run there is still queued shares the thread with
   * other runs, so only that run is cancelled, as is one too old to be listed that is not the
   * thread's active run; anything else is stopped as `stopThere` does.
   * A run whose status cannot be read fails the stop rather than stopping the whole thread.
   */
  const stopTaskThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) => {
    const runId = remote.runId;
    if (runId === undefined) return stopThere(scope, remote, key, reason);
    return forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(
        Effect.map(
          (read) =>
            read.recentRuns.find((run) => run.runId === runId)?.status === "queued" ||
            (read.thread.activeRunId !== runId &&
              !read.recentRuns.some((run) => run.runId === runId)),
        ),
        Effect.flatMap((runScoped) =>
          runScoped
            ? forwarding
                .interruptThread(scope, remote.environmentId, {
                  threadId: remote.threadId,
                  runId,
                  ...(reason === undefined ? {} : { reason }),
                  clientRequestId: `${key}:${remote.threadId}`,
                })
                .pipe(Effect.asVoid)
            : stopThere(scope, remote, key, reason),
        ),
      );
  };

  /**
   * Finds the last reply and error of `runId` on the task's thread there, newest page first.
   * Items are stored in run order, so the read ends at the result or at an earlier run's item.
   */
  const findNewestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    let run: OrchestratorMcpThreadRun | undefined;
    let olderRuns: ReadonlySet<RunId> = new Set();
    let seen = false;
    let oldest: OrchestratorMcpThreadTimelineItem | undefined;
    let beforePosition = Number.MAX_SAFE_INTEGER;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        beforePosition,
        // Only the newest page is likely to hold the result; a later one is read for its ids.
        ...(oldest === undefined
          ? { runLimit: 50, maxCharsPerItem: 20_000 }
          : { maxCharsPerItem: 1 }),
      });
      // Pages overlap by one item. Without it, a late item of an older run moved the positions.
      if (oldest !== undefined && !read.items.some((item) => item.itemId === oldest?.itemId)) {
        reply = undefined;
        seen = false;
        oldest = undefined;
        beforePosition = Number.MAX_SAFE_INTEGER;
        continue;
      }
      // Nothing is newer than the newest page, so this peer ignored the cursor and read forward.
      if (beforePosition === Number.MAX_SAFE_INTEGER && read.hasMore) return undefined;
      const current = read.recentRuns.find((candidate) => candidate.runId === runId);
      if (current !== undefined) {
        run = current;
        olderRuns = new Set(
          read.recentRuns
            .filter((candidate) => candidate.ordinal < current.ordinal)
            .map((candidate) => candidate.runId),
        );
      }
      const own = read.items.filter((item) => runId === null || item.runId === runId);
      reply ??= own.findLast((item) => item.type === "assistant_message");
      if (failed) error = own.findLast((item) => item.type === "error");
      if ((failed ? error : reply) !== undefined) break;
      // A steer can wait among another run's items, so a user message marks no boundary.
      const placed = read.items.filter(
        (item) => item.runId !== null && item.type !== "user_message",
      );
      seen ||= placed.some((item) => item.runId === runId);
      if (placed.some((item) => item.runId !== null && olderRuns.has(item.runId))) break;
      if (runId !== null && seen && placed[0] !== undefined && placed[0].runId !== runId) break;
      oldest = read.items[0];
      if (oldest === undefined || read.earlierPosition == null) break;
      // An item too large to share a page with the next one is stepped over instead.
      if (oldest.position + 1 < beforePosition) beforePosition = oldest.position + 1;
      else {
        beforePosition = oldest.position;
        oldest = undefined;
      }
    }
    return { reply, error, run };
  });

  /** The same for a peer too old to page backwards: scans the thread from its start. */
  const findOldestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
    probeSuccess: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        afterPosition,
      });
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    return { reply, error, run };
  });

  /**
   * The last reply `runId` gave on the task's thread there, which is its
   * result, read whole however long it is. A failed run prefers its error
   * from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    const newestFirst = yield* findNewestFirst(scope, remote, runId, failed).pipe(
      Effect.catchIf(PeerForwarding.refusesBeforePosition, () => Effect.undefined),
    );
    const { run, error, ...found } =
      newestFirst ?? (yield* findOldestFirst(scope, remote, runId, failed, probeSuccess));
    const reply = error ?? found.reply;
    const executedModel = run?.executedModel ?? undefined;
    if (reply === undefined) return { text: undefined, executedModel };
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
        runLimit: 1,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel,
    };
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  const syncQuestions = Effect.fn("RemoteDelegation.syncQuestions")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    known: Set<RuntimeRequestId>,
    pending: readonly RuntimeRequestId[],
  ) {
    const prefix = remoteQuestionPrefix(taskId);
    for (const id of known) {
      if (pending.includes(id)) continue;
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"], {
        runForMessageId: messageId,
      });
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued) {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${id}`),
          threadId: parentThreadId,
          runId: queued.id,
        });
      }
      known.delete(id);
    }
    if (!pending.some((id) => !known.has(id))) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    for (const id of pending) {
      if (known.has(id)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        known.add(id);
        continue;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}${id}`),
        threadId: parentThreadId,
        messageId: MessageId.make(`message:${prefix}${id}`),
        text: remoteQuestionNotice(taskId, remote.environmentId, remote.threadId, id),
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          ...(task.runId === null ? {} : { sourceRunId: task.runId }),
          outcome: "updated",
          summary: "Delegated task has a question",
          threads: [
            {
              environmentId: remote.environmentId,
              threadId: remote.threadId,
              ...(remote.title === undefined ? {} : { title: remote.title }),
            },
          ],
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      known.add(id);
    }
  });

  /** Answers sent while their task was still open here. `record` makes a task of the answer's run. */
  const lateAnswers: Array<{
    readonly taskId: NodeId;
    readonly answeredRequestId: RuntimeRequestId;
    readonly record: Effect.Effect<unknown, OrchestratorMcpFailure>;
  }> = [];

  /** Once a task has ended here, records the runs that late answers to its open questions started. */
  const recordAnswers = Effect.fnUntraced(function* (parentThreadId: ThreadId, taskId: NodeId) {
    for (const answer of lateAnswers.filter((late) => late.taskId === taskId)) {
      lateAnswers.splice(lateAnswers.indexOf(answer), 1);
      yield* readTask(parentThreadId, taskId).pipe(
        Effect.flatMap(({ thread, task }) =>
          (thread.archivedAt ?? thread.deletedAt) === null &&
          // A Stop since the task ended also stops the answer's run, so that is not recorded.
          task?.remoteChild?.stopCount === undefined &&
          task?.openQuestionRequestIds?.includes(answer.answeredRequestId) === true
            ? answer.record
            : Effect.void,
        ),
        // Enough when the parent's run just changed. Retrying longer would hold up a Stop.
        Effect.retry({ schedule: followRetry, times: 2 }),
        Effect.ignoreCause({ log: true }),
      );
    }
  });

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId, questions).pipe(
        Effect.tap(noDefect),
        // `false` means it is still running there: follow again straight away.
        Effect.repeat({ while: (done) => !done }),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() =>
          syncQuestions(parentThreadId, taskId, questions, []).pipe(
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() => recordAnswers(parentThreadId, taskId)),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        yield* stopTaskThere(scope, remote, key).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const pending = task.status === "pending";
    const waited = yield* forwarding
      .waitForThread(
        scope,
        remote.environmentId,
        {
          threadId: remote.threadId,
          ...(remote.runId === undefined ? {} : { runId: remote.runId }),
          // A queued run is looked at again soon to see it start.
          timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          // A thread there whose run ended may still be waiting on its own
          // tasks to wake it for the answer, which a task here waits for too.
          // An older peer ignores this and reports the run alone.
          untilDelegatedWorkSettled: true,
        },
        canonicalJsonDigest([...questions].toSorted()),
      )
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    // Questions that come with the result go to the completion instead of a notice of their own.
    const questionsOnly =
      waited.pendingQuestionRequestIds !== undefined && waited.resultRun === undefined;
    if (questionsOnly) {
      yield* syncQuestions(parentThreadId, taskId, questions, waited.pendingQuestionRequestIds);
    }
    if (waited.timedOut || questionsOnly) {
      if (pending && waited.status !== "queued") {
        yield* threads
          .dispatch({
            type: "delegated_task.remote.start",
            commandId: CommandId.make(`command:remote-task-start:${taskId}`),
            parentThreadId,
            taskId,
          })
          .pipe(
            // A result or a cancel recorded meanwhile ended it here first.
            Effect.catch((error) =>
              readTask(parentThreadId, taskId).pipe(
                Effect.flatMap(({ task }) =>
                  task?.status !== "pending" ? Effect.void : Effect.fail(error),
                ),
              ),
            ),
          );
      }
      return false;
    }
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        "ran-out",
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    // A peer without `runScopedThreadWait` names the thread's latest answer, which may be another
    // open follow-up's run or its restart, and no run id here names a restart. While another task
    // shares the thread, this task's answer is then its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      )) &&
      // A lookup that fails is retried with the wait rather than read as an older peer.
      !(yield* links
        .resolve(remote.environmentId)
        .pipe(Effect.map((peer) => peer.capabilities.runScopedThreadWait === true)));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    // Promoting queued sends can give several tasks one answer. Serialize only that answer
    // through the first commit so late followers (including after restart) can reuse it.
    const { environmentId, threadId } = remote;
    const { runId, status } = resultRun;
    if (status === "failed")
      failedThere.set(environmentId, DateTime.toEpochMillis(yield* DateTime.now));
    yield* resultLocks.withLock(
      canonicalJsonDigest([parentThreadId, environmentId, threadId, runId]),
      Effect.gen(function* () {
        const {
          subagents: [owner],
        } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentRemoteResult: { environmentId, threadId, runId },
        });
        const answer = Effect.gen(function* () {
          const reply = yield* lastReply(
            scope,
            remote,
            runId,
            status === "failed",
            status === "completed",
          );
          const work = yield* bringWorkBack(scope, remote, runId, thread);
          return work === undefined
            ? reply
            : { ...reply, text: `${reply.text ?? noReply}\n\n${work}` };
        });
        const reply =
          owner?.result == null
            ? yield* answer
            : { text: owner.result, executedModel: owner.executedModel };
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(status),
          reply.text ?? noReply,
          "ran-out",
          undefined,
          {
            runId,
            executedModel: reply.executedModel,
            openQuestionRequestIds: waited.pendingQuestionRequestIds ?? [...questions],
          },
        );
      }),
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<
    NodeId,
    { again: boolean; readonly questions: Set<RuntimeRequestId> }
  >();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions = new Set<RuntimeRequestId>(),
  ) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        for (const id of questions) running.questions.add(id);
        running.again = true;
        return Effect.void;
      }
      const state = { again: false, questions: new Set(questions) };
      following.set(taskId, state);
      return follow(parentThreadId, taskId, state.questions).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (task.result !== null) {
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          Effect.andThen(
            complete(
              task.threadId,
              task.id,
              terminalStatus(task.status),
              task.result,
              "stopped",
              remote.stopCount,
            ),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopTaskThere(there, remote, key, reason).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? `${cancelled}${stoppedRemoteWork(remote)}`
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined ? "stopped" : undefined,
        remote.stopCount,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          Map.groupBy(open, (task) => task.parentThreadId),
          Effect.fn("RemoteDelegation.recoverParent")(function* ([parentThreadId, tasks]) {
            // An answer while this server was down must also withdraw the queued wake.
            const { runs } = yield* threads
              .getThreadRecords(parentThreadId, ["runs"], {
                runStatuses: ["queued"],
              })
              .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
            const prefix = REMOTE_QUESTION_MESSAGE_PREFIX;
            const queued = new Map<string, Set<RuntimeRequestId>>();
            for (const { userMessageId } of runs) {
              if (!userMessageId?.startsWith(prefix)) continue;
              const separator = userMessageId.indexOf(":", prefix.length);
              if (separator < 0) continue;
              const key = userMessageId.slice(prefix.length, separator);
              const id = userMessageId.slice(separator + 1);
              if (!id.trim()) continue;
              const ids = queued.get(key) ?? new Set<RuntimeRequestId>();
              ids.add(RuntimeRequestId.make(id));
              queued.set(key, ids);
            }
            yield* Effect.forEach(
              tasks,
              ({ taskId }) =>
                followOne(parentThreadId, taskId, queued.get(encodeURIComponent(taskId))),
              { concurrency: "unbounded", discard: true },
            );
          }),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({
    accepted,
    delegate,
    delegateToLeastBusy,
    launchOnLeastBusy,
    placeForClient,
    followUp,
    cancel,
    runStatus,
    start,
  });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
