import {
  CommandId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  ProjectId,
  type ProviderInstanceId,
  ProviderDriverKind,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { unavailable } from "../mcp/threadAccess.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { isOutcomeUnknown, isReturnedThere, transportFailure } from "./PeerMcpClient.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/**
 * How long a launch that left may still arrive there, through a tunnel or proxy that already
 * answered for it. A thread not found there before this has passed may yet be started.
 */
const LAUNCH_ARRIVAL = Duration.minutes(5);
/**
 * How long one send of a launch, one look for its thread, or one stop there waits for its answer,
 * so a peer that holds the answer holds neither the caller's task id nor the follower. A send
 * that runs out may have arrived, so it is asked again like any lost reply. A look or a stop that
 * runs out says nothing about the thread, so it is made again, a stop under the same key.
 */
const LAUNCH_REPLY_TIMEOUT = Duration.seconds(30);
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

/**
 * A launch as it is first sent, kept from before the send. Its reply can be lost with a
 * thread running there, so it is asked again exactly as it was: the same caller, key and link
 * session answer with the thread the first send started. That thread's id is known here
 * beforehand, so it can also be looked for without starting anything.
 */
const Launch = Schema.Struct({
  /** Its task here, whose id derives from `commandId` whether or not it is recorded yet. */
  taskId: NodeId,
  commandId: CommandId,
  parentThreadId: ThreadId,
  parentRunId: RunId,
  parentNodeId: NodeId,
  /** The caller and key of the first send, which name the launch there on every later one. */
  requestNamespace: Schema.String,
  key: Schema.String,
  /** The link session it left under. Another session there would launch it a second time. */
  sessionId: Schema.String,
  /** The thread that session and key name there, whether or not the launch arrived. */
  threadId: ThreadId,
  /**
   * The modes no send exceeds. The caller's when it was kept, until `bound` marks them as the
   * modes its first request was built with, which are lower if the caller was lowered between.
   */
  limits: Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
  bound: Schema.optional(Schema.Literal(true)),
  /**
   * A refused launch is only looked for. `at` bounds its last possible send and
   * `reason` is what the task reports if no thread arrives.
   */
  refused: Schema.optional(
    Schema.Struct({ at: Schema.DateTimeUtcFromString, reason: Schema.String }),
  ),
  createdAt: Schema.DateTimeUtcFromString,
  environmentId: EnvironmentId,
  label: Schema.String,
  projectId: ProjectId,
  title: Schema.String,
  parentTitle: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /**
   * Every send asks for a new checkout there. Absent, as on a launch kept before this field,
   * the task runs in the project's checkout.
   */
  isolation: Schema.optional(Schema.Literal("worktree")),
  task: Schema.String,
  taskTitle: Schema.optional(Schema.String),
  completionWake: Schema.Literals(["always", "settled_only"]),
});
type Launch = typeof Launch.Type;
const LaunchJson = Schema.fromJsonString(Launch);
const encodeLaunch = Schema.encodeEffect(LaunchJson);
const decodeLaunch = Schema.decodeUnknownEffect(LaunchJson);

/** What a task ends with when nothing can say any more what its launch started there. */
const unconfirmed = (label: string, why: string) =>
  `${why} Its launch in ${label} was never confirmed, so a thread it started there may still be running and cannot be followed or stopped from here.`;

/**
 * Why a launch is unconfirmed once the tool there returned `orchestration_error` for a send.
 * The same code can follow a launch that started, on its first send too, and an older version
 * repeats a refusal that way on every later one. Its message is the other side's detail, so
 * this is kept instead.
 */
const answeredWithError =
  "The linked environment answered the launch with an error that does not say whether it started.";

const notRecorded = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Unable to record the delegated task.",
});
const unreadableLaunch = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message:
    "This server cannot read the saved launch. Its key is still reserved. Restore the receipt or use a compatible server, then retry with the same key.",
});

const parentMissing = new OrchestratorMcpFailure({
  code: "thread_not_found",
  message: "The calling thread was not found.",
});
const isMissingThread = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

/** A launch with no answer yet that is worth another look later; a follower retries on it. */
const notSettledYet = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The launch in the linked environment has no answer yet.",
});

/**
 * A key that already names this session's task in another environment. The task's id derives
 * from the session and the key alone, so answering with it would hand back a task that runs
 * somewhere else than the caller asked.
 */
const keyNamesAnother = (clientRequestId: string, label: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `This session already used clientRequestId "${clientRequestId}" for a task in ${label}, so nothing was started. Pass a different clientRequestId to delegate to another environment.`,
  });

/** A launch that was about to be asked again when its task ended here, so it was not sent. */
const endedBeforeSend = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The task ended here before its launch was asked again.",
});

/** The driver runs there; this side only labels the task with it. */
const REMOTE_DRIVER = ProviderDriverKind.make("remote");

/** The command that records a delegated task, which its task's id derives from. */
const delegateCommandId = (requestNamespace: string, key: string) =>
  CommandId.make(
    `command:mcp:${encodeURIComponent(requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
  );

/** What a launch is keyed by there, before the forwarder scopes it to its caller. */
const launchKey = (launch: Pick<Launch, "parentThreadId" | "key">) =>
  `delegate:${launch.parentThreadId}:${launch.key}`;

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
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
     * Follows every open remote task until it ends, including after a restart, a finished one
     * again when a Stop here owes it a stop there, and a launch a restart left unanswered.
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

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;

  /**
   * Keeps `launch`, which decides who sends it: true for the one caller whose row is kept.
   * False when a launch already holds its task, or its key for this thread and environment.
   */
  const claimLaunch = Effect.fn("RemoteDelegation.claimLaunch")(function* (
    launch: Launch,
    clientRequestId: string | undefined,
  ) {
    const payload = yield* encodeLaunch(launch);
    const kept = yield* sql`
      INSERT INTO peer_delegation_launches
        (task_id, parent_thread_id, environment_id, client_request_id, payload_json, created_at)
      VALUES (
        ${launch.taskId}, ${launch.parentThreadId}, ${launch.environmentId},
        ${clientRequestId ?? null}, ${payload}, ${DateTime.formatIso(launch.createdAt)}
      )
      ON CONFLICT DO NOTHING
      RETURNING task_id
    `;
    return kept.length > 0;
  });

  /** Keeps what changed of a launch that is still kept. */
  const updateLaunch = (launch: Launch) =>
    encodeLaunch(launch).pipe(
      Effect.flatMap(
        (payload) => sql`
          UPDATE peer_delegation_launches SET payload_json = ${payload}
          WHERE task_id = ${launch.taskId}
        `,
      ),
      orNotRecorded,
      Effect.asVoid,
    );

  /**
   * Keeps the modes the first request of a launch leaves under, before it leaves. A caller
   * lowered since the launch was kept sends it under less, and one raised again later must not
   * send it under more than that.
   */
  const bindLaunch = (launch: Launch) => (limits: Launch["limits"]) =>
    updateLaunch({ ...launch, limits, bound: true });

  const forgetLaunch = (taskId: NodeId) =>
    sql`DELETE FROM peer_delegation_launches WHERE task_id = ${taskId}`.pipe(Effect.asVoid);

  /** Forgets a launch no caller's key names, which nothing looks up once its task has its thread. */
  const forgetUnkeyedLaunch = (taskId: NodeId) =>
    sql`
      DELETE FROM peer_delegation_launches
      WHERE task_id = ${taskId} AND client_request_id IS NULL
    `.pipe(Effect.asVoid);

  /** Frees the key of a launch kept only to find and stop its thread. */
  const releaseKey = (taskId: NodeId) =>
    sql`
      UPDATE peer_delegation_launches SET client_request_id = NULL WHERE task_id = ${taskId}
    `.pipe(Effect.asVoid);

  type LaunchRow = { readonly task_id: string; readonly payload_json: string };

  // Another version may be able to read the launch. Keep its key reserved and never log
  // the decode error, which can include the task prompt.
  const readLaunch = (row: LaunchRow) =>
    decodeLaunch(row.payload_json).pipe(
      Effect.tapError(() =>
        Effect.logWarning("remote-delegation.launch-unreadable", { taskId: row.task_id }),
      ),
      Effect.mapError(() => unreadableLaunch),
    );

  /** The kept launch of `taskId`, or else the one that holds `key` for its thread and environment. */
  const storedLaunch = (
    taskId: NodeId,
    key?: {
      readonly parentThreadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly clientRequestId: string;
    },
  ) =>
    sql<LaunchRow>`
      SELECT task_id, payload_json FROM peer_delegation_launches
      WHERE task_id = ${taskId} OR (
        parent_thread_id = ${key?.parentThreadId ?? null}
        AND environment_id = ${key?.environmentId ?? null}
        AND client_request_id = ${key?.clientRequestId ?? null}
      )
      ORDER BY task_id = ${taskId} DESC
      LIMIT 1
    `.pipe(Effect.flatMap(([row]) => (row === undefined ? Effect.undefined : readLaunch(row))));

  const storedLaunches = sql<{ task_id: string; parent_thread_id: string }>`
    SELECT task_id, parent_thread_id FROM peer_delegation_launches ORDER BY created_at ASC
  `;

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities.resolve(here.workspaceRoot))?.canonicalKey;
    if (key === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const matches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      matches.push(
        ...listed.projects.filter((project) => project.repositoryIdentity?.canonicalKey === key),
      );
      cursor = listed.nextCursor;
    }
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${key}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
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

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const parent = yield* threads
        .getThreadRecords(scope.thread.threadId, ["runs"])
        .pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestratorProjectionError" && isMissingThread(error.cause)
              ? parentMissing
              : unavailable(),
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
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      // A keyed request that already has its task starts nothing: it is that task's again.
      if (input.clientRequestId !== undefined) {
        const taskId = yield* joinKeyed(scope, target.environmentId, input.clientRequestId).pipe(
          orNotRecorded,
          Effect.flatMap(Effect.fromResult),
        );
        if (taskId !== undefined) return { taskId };
      }
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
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
          ? inherited.options
          : undefined;
      // Only full access may pick an agent's own mode there, and the other side cannot see
      // that this thread already runs in one. Below that the task starts in the agent's default.
      const options =
        target.options ??
        (inheritedOptions === undefined ||
        (parent.thread.runtimeMode === "full-access" &&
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
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = delegateCommandId(scope.requestNamespace, key);
      const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
      const parentThreadId = scope.thread.threadId;
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      // Read last, after every lookup above: the link session and the caller's modes that
      // every send of this launch is held to.
      const grant = yield* forwarding.launchGrant(
        scope,
        target.environmentId,
        launchKey({ parentThreadId, key }),
      );
      const launch: Launch = {
        taskId,
        commandId,
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId,
        requestNamespace: scope.requestNamespace,
        key,
        ...grant,
        createdAt: yield* DateTime.now,
        environmentId: target.environmentId,
        label: link?.label ?? target.environmentId,
        projectId,
        title: input.title ?? parent.thread.title,
        parentTitle: parent.thread.title,
        modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        ...(interactionMode === undefined ? {} : { interactionMode }),
        ...(input.isolation === "worktree" ? { isolation: "worktree" as const } : {}),
        task: taskPrompt(input),
        ...(input.title === undefined ? {} : { taskTitle: input.title }),
        completionWake: input.mode === "wait" ? "settled_only" : "always",
      };
      const turn = takeFirstTurn(taskId);
      const sent =
        turn !== undefined &&
        (yield* Effect.gen(function* () {
          // Read again under the turn: the lookups above can outlast another request of this
          // key from its first send to the end of its task, which leaves no launch to find.
          if (
            input.clientRequestId !== undefined &&
            (yield* recordedTask(scope, target.environmentId, input.clientRequestId).pipe(
              orNotRecorded,
              Effect.flatMap(Effect.fromResult),
            )) !== undefined
          ) {
            return true;
          }
          const claimed = yield* claimLaunch(launch, input.clientRequestId).pipe(orNotRecorded);
          if (claimed) yield* sendFirst(scope, launch);
          return claimed;
        }).pipe(Effect.ensuring(followAfterFirst(launch, turn))));
      // Another caller's launch holds the task or its key, so this request is that task's.
      return sent ? { taskId } : yield* delegate(scope, input);
    },
  );

  /** A failure to record or keep a task, as the caller hears it; the log gets the cause. */
  const orNotRecorded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) => Effect.logWarning("remote-delegation.record-failed", { cause })),
      Effect.mapError((cause) => (cause === unreadableLaunch ? unreadableLaunch : notRecorded)),
    );

  /**
   * The task this session recorded for a key, if it has one. Refused when that task runs in
   * another environment than this request names.
   */
  const recordedTask = Effect.fn("RemoteDelegation.recordedTask")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    clientRequestId: string,
  ) {
    const own = IdAllocator.derive.delegatedTaskNode({
      commandId: delegateCommandId(scope.requestNamespace, clientRequestId),
    });
    const { task } = yield* readTask(scope.thread.threadId, own);
    const there = task?.remoteChild ?? task?.remoteLaunch;
    return there !== undefined && there.environmentId !== environmentId
      ? Result.fail(keyNamesAnother(clientRequestId, there.label))
      : Result.succeed(task === undefined ? undefined : own);
  });

  /**
   * The task a keyed request already has here, so that asking again starts nothing. A key is its
   * provider session's. A launch left without an answer is also its key's for the thread's other
   * sessions while its task is open: a new one retrying under its own name would start a second
   * thread there. A key the session used for another environment is refused, with nothing joined.
   */
  const joinKeyed = Effect.fn("RemoteDelegation.joinKeyed")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    clientRequestId: string,
  ) {
    const parentThreadId = scope.thread.threadId;
    const own = IdAllocator.derive.delegatedTaskNode({
      commandId: delegateCommandId(scope.requestNamespace, clientRequestId),
    });
    while (true) {
      const recorded = yield* recordedTask(scope, environmentId, clientRequestId);
      if (Result.isFailure(recorded) || recorded.success !== undefined) return recorded;
      const launch = yield* storedLaunch(own, { parentThreadId, environmentId, clientRequestId });
      // Found by this session's task id, whichever environment it was kept for.
      if (launch?.taskId === own && launch.environmentId !== environmentId) {
        return Result.fail(keyNamesAnother(clientRequestId, launch.label));
      }
      const first = following.get(launch?.taskId ?? own)?.first;
      if (first === undefined) {
        if (launch === undefined) return Result.succeed(undefined);
        const { task } = yield* readTask(parentThreadId, launch.taskId);
        // Another session's task that ended here: this request is a launch of its own.
        if (task !== undefined && task.result !== null) {
          yield* releaseKey(launch.taskId);
          return Result.succeed(undefined);
        }
        // Cut off before its task was recorded.
        if (task === undefined) yield* recordLaunching(launch);
        yield* followOne(parentThreadId, launch.taskId).pipe(Effect.forkIn(followers));
        return Result.succeed(launch.taskId);
      }
      // A first send still out from here answers for this request too. Nothing is asked or
      // recorded beside it: what it leaves is read once it is over.
      yield* Deferred.await(first);
      // A successful first send releases the key. A caller already waiting on that send
      // still owns its answer, even if the two callers have different session namespaces.
      if (launch !== undefined && launch.taskId !== own) {
        const { task } = yield* readTask(parentThreadId, launch.taskId);
        if (task !== undefined) return Result.succeed(task.id);
      }
    }
  });

  /** What every send of a launch, and every look for its thread, leaves under and waits by. */
  const launchBinding = (launch: Launch): PeerForwarding.PeerCallBinding => ({
    sessionId: launch.sessionId,
    limits: launch.limits,
    replyTimeout: LAUNCH_REPLY_TIMEOUT,
  });

  /**
   * `t3_thread_launch` there, the same request on every send. It leaves only as the link
   * session it was kept under, and never above the caller's modes at that time. Whichever
   * send is built first binds the launch to the modes it leaves under; see `bindLaunch`.
   * `beforeSend` can still hold the request back as it is about to leave.
   */
  const askLaunch = (
    scope: ThreadScope,
    launch: Launch,
    beforeSend?: Effect.Effect<void, OrchestratorMcpFailure>,
  ) =>
    forwarding
      .call(
        scope,
        ProjectToolkit.tools.t3_thread_launch,
        launch.environmentId,
        {
          projectId: launch.projectId,
          title: launch.title,
          modelSelection: launch.modelSelection,
          ...(launch.runtimeMode === undefined ? {} : { runtimeMode: launch.runtimeMode }),
          ...(launch.interactionMode === undefined
            ? {}
            : { interactionMode: launch.interactionMode }),
          // A launch that names no workspace gets the peer's new-thread default, which can be a
          // worktree, so a shared task names the project's checkout. A remote worktree branches
          // from the peer project's default branch, fetching only its configured remote.
          workspaceStrategy:
            launch.isolation === "worktree"
              ? { type: "worktree" as const, startFromOrigin: true }
              : { type: "root" as const },
          message: launch.task,
          clientRequestId: launchKey(launch),
          // The thread there shows it is this thread's subagent, with a way back.
          delegatedFrom: {
            environmentId: hereId,
            threadId: launch.parentThreadId,
            title: launch.parentTitle,
          },
        },
        {
          ...launchBinding(launch),
          ...(launch.bound === true ? {} : { bind: bindLaunch(launch) }),
          ...(beforeSend === undefined ? {} : { beforeSend }),
        },
      )
      .pipe(
        // An older peer requires a base for a new checkout. That refusal holds for every send.
        Effect.catchIf(
          (error) =>
            launch.isolation === "worktree" &&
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

  /**
   * The first send of a launch this caller kept. Answered, its task is recorded with its
   * thread. A definite refusal started nothing there, so nothing is kept and the caller hears
   * it. With no answer in time the other side may have accepted it: the caller gets its task
   * now, and the follower asks again under the same key until the other side says.
   */
  const sendFirst = (scope: ThreadScope, launch: Launch) => {
    const recordThread = (
      remoteChild: OrchestrationV2RemoteTaskChild,
      modelSelection: ModelSelection,
    ) =>
      threads.dispatch({ ...taskRecord(launch), modelSelection, remoteChild }).pipe(
        // A failed write leaves the launch for the follower. Only a durable rejection (such
        // as Stop) means the task can never be recorded and its child must be stopped.
        Effect.flatMap((result) =>
          result.replayed
            ? attachLaunching(launch, remoteChild, modelSelection).pipe(
                Effect.flatMap((attached) => (attached ? Effect.void : Effect.fail(notRecorded))),
              )
            : forgetLaunch(launch.taskId).pipe(Effect.ignoreCause({ log: true })),
        ),
        orNotRecorded,
      );
    const unsaid = unconfirmed(launch.label, answeredWithError);
    // A bare error from the tool there can follow a launch that started, so its thread is looked
    // for. This was the only send: missing there, nothing started, and the caller hears the
    // refusal. Found, it is the task's. With no answer the task stays open, only looked for.
    const lookAfterBareError = (kept: Launch, failure: OrchestratorMcpFailure) =>
      findLaunched(
        followScope(
          { threadId: kept.parentThreadId, providerInstanceId: scope.thread.providerInstanceId },
          kept,
        ),
        kept,
      ).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((found) =>
          found === "missing"
            ? endLaunch(kept, unsaid).pipe(
                Effect.ignoreCause({ log: true }),
                Effect.andThen(Effect.fail(failure)),
              )
            : found === undefined || found === "no-run"
              ? recordLaunching(kept).pipe(orNotRecorded)
              : recordThread(found, kept.modelSelection),
        ),
      );
    // Clear a definite refusal or mark it lookup-only if cleanup fails. A restart
    // must never replay it. Leave storage retries interruptible during shutdown.
    return Effect.uninterruptibleMask((restore) =>
      restore(askLaunch(scope, launch)).pipe(
        Effect.matchEffect({
          onSuccess: (launched) =>
            restore(recordThread(launchedChild(launch, launched), launched.modelSelection)),
          onFailure: Effect.fn("RemoteDelegation.launchFailed")(
            (failure: OrchestratorMcpFailure) => {
              if (isOutcomeUnknown(failure))
                return restore(recordLaunching(launch).pipe(orNotRecorded));
              const ambiguous = isReturnedThere(failure) && failure.code === "orchestration_error";
              const reason = ambiguous ? unsaid : failure.message;
              const write = keepLookOnly(launch, reason);
              const keep = write.pipe(
                Effect.catch(() => restore(write.pipe(Effect.retry(followRetry)))),
              );
              return ambiguous
                ? keep.pipe(Effect.flatMap((kept) => restore(lookAfterBareError(kept, failure))))
                : endLaunch(launch, reason).pipe(
                    Effect.catch(() => keep),
                    Effect.andThen(Effect.fail(failure)),
                  );
            },
          ),
        }),
      ),
    ).pipe(
      // Cut off with the launch maybe on its way, or its answer not recorded yet: its task is
      // recorded as launching. No wait of its caller will deliver the result, so it wakes the parent.
      Effect.onInterrupt(() =>
        recordLaunching(launch).pipe(
          Effect.andThen(
            launch.completionWake === "always"
              ? Effect.void
              : threads.dispatch({
                  type: "delegated_task.wake-policy",
                  commandId: CommandId.make(`command:remote-task-wake:${launch.taskId}`),
                  parentThreadId: launch.parentThreadId,
                  taskId: launch.taskId,
                  completionWake: "always",
                }),
          ),
          Effect.ignoreCause({ log: true }),
        ),
      ),
    );
  };

  /** What both records of a launch's task share: one with its thread there, one still launching. */
  const taskRecord = (launch: Launch) => ({
    type: "delegated_task.remote.request" as const,
    commandId: launch.commandId,
    parentThreadId: launch.parentThreadId,
    parentRunId: launch.parentRunId,
    parentNodeId: launch.parentNodeId,
    task: launch.task,
    ...(launch.taskTitle === undefined ? {} : { title: launch.taskTitle }),
    driver: REMOTE_DRIVER,
    completionWake: launch.completionWake,
  });

  /**
   * Records the task of a launch that has no answer yet, so its caller can check and cancel
   * it while its follower asks again. Refused once a Stop reached the parent's run: the
   * follower then stops whatever the launch started.
   */
  const recordLaunching = (launch: Launch) =>
    threads.dispatch({
      ...taskRecord(launch),
      modelSelection: launch.modelSelection,
      remoteLaunch: { environmentId: launch.environmentId, label: launch.label },
    });

  /**
   * Gives a task recorded while it was launching the thread its launch started, whether or
   * not it ended here meanwhile. True when the task now follows `remoteChild`. Each attempt is
   * its own command, as in `complete`: a failed one is recorded as rejected and would refuse
   * every later attempt under its id.
   */
  const attachLaunching = Effect.fn("RemoteDelegation.attachLaunching")(function* (
    launch: Launch,
    remoteChild: OrchestrationV2RemoteTaskChild,
    modelSelection: ModelSelection,
  ) {
    const { task } = yield* readTask(launch.parentThreadId, launch.taskId);
    if (task?.remoteChild !== undefined) return task.remoteChild.threadId === remoteChild.threadId;
    if (task?.remoteLaunch === undefined) return false;
    const attempt = yield* random.uuidV4();
    yield* threads.dispatch({
      type: "delegated_task.remote.attach",
      commandId: CommandId.make(`command:remote-task-attach:${launch.taskId}:${attempt}`),
      parentThreadId: launch.parentThreadId,
      taskId: launch.taskId,
      modelSelection,
      remoteChild,
    });
    // An unkeyed launch has done its work. A keyed one still names the task until it ends.
    yield* forgetUnkeyedLaunch(launch.taskId).pipe(Effect.ignoreCause({ log: true }));
    return true;
  });

  /**
   * Bounds a stop the follower or a launch's first send owes a thread there, the look before it
   * included. Run out, it says nothing about whether the stop arrived: it fails as a lost reply
   * does, so nothing records the thread as stopped and the next look sends the same stop again.
   */
  const answeredInTime = <A, R>(stop: Effect.Effect<A, OrchestratorMcpFailure, R>) =>
    stop.pipe(
      Effect.timeoutOrElse({
        duration: LAUNCH_REPLY_TIMEOUT,
        orElse: () => Effect.fail(transportFailure.replyTimedOut),
      }),
    );

  /** Stops a thread there that no task here follows. Gone, or above what this side may touch, ends it too. */
  const stopUnrecorded = (
    scope: ThreadScope,
    remoteChild: OrchestrationV2RemoteTaskChild,
    taskId: NodeId,
  ) =>
    stopThere(scope, remoteChild, "stop").pipe(
      answeredInTime,
      Effect.catchIf(
        (error) => isFinal(error) || isModeRefusal(error),
        (error) =>
          Effect.logWarning("A linked environment refused to stop an unrecorded task", {
            taskId,
            reason: error.message,
          }),
      ),
    );

  /** The thread a launch's answer names, as its task follows it. */
  const launchedChild = (
    launch: Launch,
    launched: Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch>,
  ): OrchestrationV2RemoteTaskChild => ({
    environmentId: launch.environmentId,
    threadId: launched.threadId,
    label: launch.label,
    title: launch.title,
    ...(launched.runId === null ? {} : { runId: launched.runId }),
  });

  /**
   * Ends a launch that left nothing this side can follow. Its task, if one was recorded while
   * it was launching, fails with `reason` and stays readable as that. The launch is forgotten
   * only after that: it holds the reason, so a failed write or a restart between the two leaves
   * the next look to fail the task with it, where a launch forgotten first would read as lost.
   */
  const endLaunch = Effect.fn("RemoteDelegation.endLaunch")(function* (
    launch: Launch,
    reason: string,
  ) {
    const { task } = yield* readTask(launch.parentThreadId, launch.taskId);
    if (task !== undefined && task.remoteChild === undefined && task.result === null) {
      yield* complete(launch.parentThreadId, launch.taskId, "failed", reason, undefined);
    }
    yield* forgetLaunch(launch.taskId);
  });

  /**
   * Keeps that a launch is never sent again, only looked for, and what its task fails with if
   * no thread arrives. A restart must not forget it: a send that left may still start its thread.
   */
  const keepLookOnly = Effect.fn("RemoteDelegation.keepLookOnly")(function* (
    launch: Launch,
    reason: string,
  ) {
    const kept: Launch = {
      // Read again: its last ask may have bound it.
      ...((yield* storedLaunch(launch.taskId).pipe(orNotRecorded)) ?? launch),
      refused: { at: yield* DateTime.now, reason },
    };
    yield* updateLaunch(kept);
    return kept;
  });

  /**
   * Looks for the thread a launch names there, as the link session and under the modes it left
   * by. A successful read can find the thread without its original run. A
   * look with no answer in time fails, which says nothing about the thread.
   */
  const findLaunched = (there: ThreadScope, launch: Launch) =>
    forwarding
      .readThread(
        there,
        launch.environmentId,
        {
          threadId: launch.threadId,
          afterPosition: -1,
          limit: 1,
          maxCharsPerItem: 1,
          runLimit: 50,
        },
        launchBinding(launch),
      )
      .pipe(
        Effect.map((read) => {
          // On a long thread the first run has left the recent page. The launch command
          // names both the thread and its initial message. Never follow a later run instead.
          const first = read.items[0];
          const original = read.recentRuns.find((run) => run.ordinal === 1);
          if (original?.status === "rolled_back") return "no-run" as const;
          const runId =
            original?.runId ??
            (first?.messageId === MessageId.make(launch.threadId) && first.createdBy === "agent"
              ? first.runId
              : null);
          if (runId === null) return "no-run" as const;
          return {
            environmentId: launch.environmentId,
            threadId: launch.threadId,
            label: launch.label,
            title: launch.title,
            runId,
          } satisfies OrchestrationV2RemoteTaskChild;
        }),
        // Only the tool there can say the thread is missing: the same code from this side is
        // about the parent here.
        Effect.catchIf(
          (error) => isReturnedThere(error) && error.code === "thread_not_found",
          () => Effect.succeed("missing" as const),
        ),
        // A refused read (for example an unsupported argument on an older peer)
        // says nothing about the launch. Only losing the caller or link ends lookup.
        Effect.catchIf(
          (error) =>
            !isReturnedThere(error) &&
            (error.code === "capability_denied" || error.code === "thread_not_found"),
          (error) =>
            Effect.logWarning("A launch could not be looked for in a linked environment", {
              taskId: launch.taskId,
              reason: error.message,
            }).pipe(Effect.as(undefined)),
        ),
        Effect.mapError(() => notSettledYet),
      );

  /**
   * One look at a launch with no answer: false once its task has its thread there, true once
   * nothing is left to follow. An open task is asked for again as kept, which answers with the
   * first send's thread or starts it now. One that ended here, was never recorded, or is kept as
   * refused starts nothing: its thread is only looked for while a send may still arrive.
   */
  const settleLaunch = Effect.fn("RemoteDelegation.settleLaunch")(function* (
    kept: Launch,
    task: OrchestrationV2Subagent | undefined,
    providerInstanceId: ProviderInstanceId,
    sequence: number,
  ) {
    let launch = kept;
    const parent = { threadId: launch.parentThreadId, providerInstanceId };
    if (task !== undefined && task.result === null && launch.refused === undefined) {
      const scope: ThreadScope = {
        environmentId: hereId,
        requestNamespace: launch.requestNamespace,
        thread: { ...parent, providerSessionId: launch.requestNamespace },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      // Read again as the request is about to leave: setting up its session can outlast a
      // cancel or Stop here, and a launch sent after one would start the task it ended. The
      // caller's modes are still read after this, so the race below covers what is left.
      const stillOpen = readTask(launch.parentThreadId, launch.taskId).pipe(
        Effect.mapError(() => notSettledYet),
        Effect.flatMap((read) =>
          read.task?.result === null ? Effect.void : Effect.fail(endedBeforeSend),
        ),
      );
      // A cancel or Stop here also ends the asking, without waiting for its answer.
      const asked = yield* askLaunch(scope, launch, stillOpen).pipe(
        Effect.result,
        Effect.raceFirst(
          Effect.as(endedHere(launch.parentThreadId, launch.taskId, sequence), undefined),
        ),
      );
      // Ended here meanwhile: the next look only searches for its thread.
      if (asked === undefined) return false;
      if (Result.isSuccess(asked)) {
        const remoteChild = launchedChild(launch, asked.success);
        // Its task is recorded, so the thread only has to be attached. An attach that fails
        // keeps the launch and fails this look: the next one asks again and gets the same thread.
        if (!(yield* attachLaunching(launch, remoteChild, asked.success.modelSelection))) {
          // The task follows another thread or is gone, so nothing here follows this one.
          yield* stopUnrecorded(followScope(parent, remoteChild), remoteChild, launch.taskId);
        }
        return false;
      }
      const refusal = asked.failure;
      if (refusal === endedBeforeSend) return false;
      // No answer, or links are off here for now: asked again later. An `orchestration_error`
      // is an answer only when the tool there returned it.
      const unspecific = refusal.code === "orchestration_error";
      if (
        (unspecific && !isReturnedThere(refusal)) ||
        refusal === PeerForwarding.linkedEnvironmentsOff
      ) {
        return yield* notSettledYet;
      }
      // Refused, which a restart must not forget: an earlier send may still arrive and start
      // its thread. A link gone or replaced, modes lowered here since, or a bare error from the
      // tool there says nothing about that send. Any other refusal is the other side's answer
      // to this launch. Retry the write itself so a failed write cannot resend the launch.
      launch = yield* keepLookOnly(
        launch,
        unspecific
          ? unconfirmed(launch.label, answeredWithError)
          : refusal.code === "capability_denied" || isModeRefusal(refusal)
            ? unconfirmed(launch.label, refusal.message)
            : refusal.message,
      ).pipe(Effect.retry(followRetry));
    }
    const there = followScope(parent, launch);
    // A miss answers for when it was asked: a send can arrive while its reply is on the way back.
    // A look with no answer in time is no miss: it fails, and the next one asks again.
    const lookedAt = yield* DateTime.now;
    const found = yield* findLaunched(there, launch);
    if (typeof found === "object") {
      // An open task runs on as its thread. An ended one owes it a stop, as any ended task does.
      if (task === undefined) {
        // The peer can commit before the first local task write fails. Retry that write
        // under its original command id. A persisted rejection survives every retry.
        const recorded = yield* recordLaunching(launch).pipe(
          Effect.as(true),
          Effect.catchTags({
            OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed(false),
          }),
        );
        if (!recorded) {
          yield* stopUnrecorded(there, found, launch.taskId);
          return true;
        }
      }
      return !(yield* attachLaunching(launch, found, launch.modelSelection));
    }
    // Not there now, but a send that left may still be on its way.
    const since = launch.refused?.at ?? task?.completedAt ?? launch.createdAt;
    if (
      found !== undefined &&
      Duration.isLessThan(DateTime.distance(since, lookedAt), LAUNCH_ARRIVAL)
    ) {
      return yield* notSettledYet;
    }
    if (launch.refused !== undefined) {
      yield* endLaunch(
        launch,
        found === "no-run"
          ? unconfirmed(launch.label, "The linked thread no longer identifies the original run.")
          : launch.refused.reason,
      );
    }
    return true;
  });

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"])
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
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
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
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
            runId: sent.runId,
          },
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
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

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted" | "cancel-launch",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    executedModel?: string,
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status: status === "cancel-launch" ? "cancelled" : status,
        ...(status === "cancel-launch" ? { cancelLaunch: true } : {}),
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(executedModel === undefined ? {} : { executedModel }),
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
    remote: Pick<OrchestrationV2RemoteTaskChild, "threadId">,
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

  // A cancel key remembers which request was made while the task was open. A separate
  // receipt keeps each follower stop scoped to its run, even if a lost reply leaves that
  // run looking finished. A later Stop gets its own generation and chooses again.
  const stopReceipt = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    kind: "cancel" | "stop-run",
    key: string,
  ) => {
    const commandId = CommandId.make(`command:remote-task-${kind}:${taskId}:${key}`);
    return {
      chosen: receipts.getByCommandId(commandId).pipe(Effect.map(Option.isSome), orNotRecorded),
      keep: DateTime.now.pipe(
        Effect.flatMap((acceptedAt) =>
          receipts.insertIfAbsent({
            commandId,
            threadId: parentThreadId,
            commandType: `delegated_task.remote.${kind}`,
            acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          }),
        ),
        orNotRecorded,
        Effect.asVoid,
      ),
    };
  };

  /**
   * A queued or displaced run shares the thread. A delayed task cancel can also find
   * its run finished and new work in progress. Parent Stop still covers follow-up work.
   */
  const stopTaskThere = Effect.fn("RemoteDelegation.stopTaskThere")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason: string | undefined,
    runOnly: ReturnType<typeof stopReceipt>,
    source: "cancel" | "parent",
  ) {
    const runId = remote.runId;
    if (runId === undefined) {
      if (remote.stopScope === "run")
        return yield* new OrchestratorMcpFailure({
          code: "run_not_found",
          message: "The linked task has no identifiable run. Check the linked thread.",
        });
      return yield* stopThere(scope, remote, key, reason);
    }
    const stopRun = forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        runId,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);
    if (remote.stopScope === "run" || (yield* runOnly.chosen)) return yield* stopRun;
    return yield* forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(
        Effect.map((read) => {
          const run = read.recentRuns.find((candidate) => candidate.runId === runId);
          if (run === undefined) {
            // A parent Stop still owns the launched thread after its first run ages out.
            const first = IdAllocator.derive.run({ threadId: remote.threadId, ordinal: 1 });
            return read.thread.activeRunId !== runId && (source === "cancel" || runId !== first);
          }
          if (run.status === "queued") return true;
          if (source === "parent") return false;
          // A completed run may still own delegates. A later message that never
          // started does not take ownership of the thread away from that run.
          if (read.thread.activeRunId !== null) return read.thread.activeRunId !== runId;
          return read.recentRuns.some(
            (other) => other.ordinal > run.ordinal && other.startedAt !== null,
          );
        }),
        Effect.flatMap((runScoped) =>
          runScoped ? Effect.andThen(runOnly.keep, stopRun) : stopThere(scope, remote, key, reason),
        ),
      );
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
    reply = error ?? reply;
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

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (parentThreadId: ThreadId, taskId: NodeId): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId).pipe(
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
              const launching = task?.remoteLaunch;
              // A task with its result keeps it; completing it again would owe another stop there.
              if ((remote === undefined && launching === undefined) || task?.result !== null)
                return;
              const result =
                remote === undefined
                  ? unconfirmed(launching!.label, "Asking for its launch again failed repeatedly.")
                  : `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.ignoreCause({ log: true }),
        // However it ended, no launch kept for it is left behind.
        Effect.andThen(forgetLaunch(taskId).pipe(Effect.ignoreCause({ log: true }))),
      );
    });

  /** Ends once the task has its result here, by a cancel, a Stop or a report after `sequence`. */
  const endedHere = (parentThreadId: ThreadId, taskId: NodeId, sequence: number) =>
    threads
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

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) {
      // No thread there yet: its launch has no answer, which comes first.
      const launch = yield* storedLaunch(taskId);
      if (launch !== undefined) {
        return yield* settleLaunch(launch, task, thread.providerInstanceId, sequence);
      }
      // Launching with no launch kept: nothing can say what it started.
      if (task?.remoteLaunch !== undefined && task.result === null) {
        yield* complete(
          parentThreadId,
          taskId,
          "failed",
          unconfirmed(task.remoteLaunch.label, "The record of its launch was lost."),
          undefined,
        );
      }
      return true;
    }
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
        // A cancel that lost the race to the result sets stoppedThere to false without
        // advancing stopCount. A later parent Stop always gets its own count.
        const cancelled =
          remote.stopCount === undefined &&
          (task.status === "cancelled" || remote.stoppedThere === false);
        yield* stopTaskThere(
          scope,
          remote,
          key,
          undefined,
          stopReceipt(parentThreadId, taskId, "stop-run", count),
          cancelled ? "cancel" : "parent",
        ).pipe(
          answeredInTime,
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
    const pending = task.status === "pending";
    const waited = yield* forwarding
      .waitForThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        ...(remote.runId === undefined ? {} : { runId: remote.runId }),
        // A wait there ends only with the run, so a queued one is looked at again soon to see it start.
        timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
        // A thread there whose run ended may still be waiting on its own
        // tasks to wake it for the answer, which a task here waits for too.
        // An older peer ignores this and reports the run alone.
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.raceFirst(endedHere(parentThreadId, taskId, sequence)));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.timedOut) {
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
    const result = yield* lastReply(
      scope,
      remote,
      resultRun.runId,
      resultRun.status === "failed",
      resultRun.status === "completed",
    );
    yield* complete(
      parentThreadId,
      taskId,
      terminalStatus(resultRun.status),
      result.text ?? noReply,
      "ran-out",
      undefined,
      result.executedModel,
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

  /**
   * Whose turn it is to work on a task's launch and thread there: one fiber at a time, a
   * launch's first send and then its follower. `first` ends with the first send.
   */
  type Turn = { again: boolean; first: Deferred.Deferred<void> | undefined };
  const following = new Map<NodeId, Turn>();

  /** The turn of a task for its launch's first send, unless something works on the task already. */
  const takeFirstTurn = (taskId: NodeId) => {
    if (following.has(taskId)) return undefined;
    const turn: Turn = { again: false, first: Deferred.makeUnsafe() };
    following.set(taskId, turn);
    return turn;
  };

  /** Ends a first send's turn by handing it to the task's follower, which ends at once with nothing kept. */
  const followAfterFirst = (launch: Launch, turn: Turn) =>
    Effect.suspend(() => {
      const first = turn.first;
      turn.first = undefined;
      return followOne(launch.parentThreadId, launch.taskId, turn).pipe(
        Effect.forkIn(followers),
        Effect.andThen(first === undefined ? Effect.void : Deferred.succeed(first, undefined)),
      );
    });

  /**
   * `follow`, at most once per task, or on from the `turn` its launch's first send took.
   * Asked again while it runs, say by a Stop here on a task that already has its result, it
   * looks once more before it ends, so that stop is not missed.
   */
  const followOne = (parentThreadId: ThreadId, taskId: NodeId, turn?: Turn) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined && running !== turn) {
        running.again = true;
        return Effect.void;
      }
      const state = running ?? { again: false, first: undefined };
      following.set(taskId, state);
      return follow(parentThreadId, taskId).pipe(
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
      const { reason } = input;
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      const recordFailed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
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
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (input.clientRequestId !== undefined) {
        const request = stopReceipt(task.threadId, task.id, "cancel", key);
        if (task.result === null) {
          // Even a failed status read hands this request to the follower.
          yield* request.keep.pipe(recordFailed);
        } else if (yield* request.chosen.pipe(recordFailed)) {
          return { taskId: task.id, status: terminalStatus(task.status) };
        }
      }
      if (remote === undefined) {
        if (task.remoteLaunch === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "task_not_found",
            message: `Delegated task ${task.id} is not remote.`,
          });
        }
        // Its launch has no answer yet, so there is no thread to stop. The task ends here;
        // its follower looks for what the launch started, starts nothing more, and stops it.
        if (task.result === null) {
          yield* complete(
            task.threadId,
            task.id,
            "cancel-launch",
            `${cancelled} Its launch in ${task.remoteLaunch.label} had no answer yet: a thread it started there is stopped once it is found, and may still be running until then.`,
            undefined,
          ).pipe(recordFailed);
        }
        yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
        return {
          taskId: task.id,
          status: task.result === null ? "cancel_requested" : terminalStatus(task.status),
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const there = followScope(scope.thread, remote);
      if (task.result !== null) {
        if (remote.stopScope === "run") {
          return { taskId: task.id, status: terminalStatus(task.status) };
        }
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          answeredInTime,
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
      // An open task has no stop count, so "stop" names the stop its follower sends when this
      // one's answer is lost. A run-only choice made here is kept for it: looking again, it would
      // read the run this stop cancelled as ended and stop the whole thread. A choice that cannot
      // be read or kept fails this cancel before anything leaves, and the task stays open.
      const handoff = stopReceipt(task.threadId, task.id, "stop-run", "stop");
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopTaskThere(there, remote, key, reason, handoff, "cancel").pipe(
        answeredInTime,
        Effect.as(undefined),
        Effect.catch((error) =>
          error === notRecorded ? recordFailed(Effect.fail(error)) : Effect.succeed(error.message),
        ),
      );
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined ? "stopped" : undefined,
        remote.stopCount,
      ).pipe(recordFailed);
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      // Still launching: no run there has started that this side knows of.
      if (remote === undefined && task.remoteLaunch !== undefined) return "starting";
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

  /**
   * A launch a restart cut off before its task was recorded gets it recorded as launching, so
   * its follower can ask for it again. Refused once the parent was stopped: its follower then
   * only looks for what the launch started.
   */
  const recoverLaunch = Effect.fn("RemoteDelegation.recoverLaunch")(
    function* (parentThreadId: ThreadId, taskId: NodeId) {
      if (following.has(taskId)) return;
      const parent = yield* threads.getThreadShell(parentThreadId);
      // Nothing can be asked or stopped as a thread that is gone.
      if (parent === null || parent.deletedAt !== null) return yield* forgetLaunch(taskId);
      const { task } = yield* readTask(parentThreadId, taskId);
      if (task === undefined) {
        const launch = yield* storedLaunch(taskId);
        if (launch === undefined) return;
        yield* recordLaunching(launch).pipe(
          Effect.catchTags({ OrchestratorCommandPreviouslyRejectedError: () => Effect.void }),
        );
      }
      yield* followOne(parentThreadId, taskId);
    },
    Effect.retry(followRetry),
    Effect.ignoreCause({ log: true }),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        // Start each follower independently. A bad launch must not block the rest of
        // the scan, and a failed scan must not leave every task waiting for a restart.
        const launches = yield* storedLaunches.pipe(Effect.retry(followRetry));
        const open = yield* projections.getOpenRemoteDelegatedTasks.pipe(Effect.retry(followRetry));
        const tasks = new Map(
          open.map(({ parentThreadId, taskId }) => [taskId, followOne(parentThreadId, taskId)]),
        );
        for (const row of launches) {
          const taskId = NodeId.make(row.task_id);
          if (!tasks.has(taskId)) {
            tasks.set(taskId, recoverLaunch(ThreadId.make(row.parent_thread_id), taskId));
          }
        }
        yield* Effect.all(tasks.values(), { concurrency: "unbounded", discard: true });
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({ delegate, followUp, cancel, runStatus, start });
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
