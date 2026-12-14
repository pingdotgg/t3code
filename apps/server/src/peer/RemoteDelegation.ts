import {
  CommandId,
  type EnvironmentId,
  MessageId,
  NodeId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type ProjectId,
  type ProviderInstanceId,
  ProviderDriverKind,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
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

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/**
 * How long one cancel or Stop waits for a linked environment to answer, including the reads
 * before and after the stop. A stop that runs out says nothing about whether it arrived: it
 * fails as a lost reply does, so nothing records the thread as stopped and the same stop is
 * sent again under the same key.
 */
const STOP_REPLY_TIMEOUT = Duration.seconds(30);
const stopReplyTimedOut = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment did not answer in time.",
});
/** Bounds one stop there, or one read for it, by `STOP_REPLY_TIMEOUT`. */
const answeredBeforeStopTimeout = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  request.pipe(
    Effect.timeoutOrElse({
      duration: STOP_REPLY_TIMEOUT,
      orElse: () => Effect.fail(stopReplyTimedOut),
    }),
  );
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
     * A send that starts or queues another run on a delegated thread gets its own
     * task, even while the previous run still waits on a user-only card.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Cancels this task, preserving any earlier result and any later independent run.
     * Repeating the same `clientRequestId` stops nothing more.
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
     * The task's run there, or the run that continues it after a restart, and what its thread
     * there waits on a person for, from one read. Null when it cannot be read: an unreachable
     * machine reads as no news. The requests are the thread's, so they are reported only while
     * that run is the one active there: any other run's requests hold up that run, not this task.
     */
    readonly runState: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<{
      readonly status: OrchestratorMcpThreadRun["status"] | null;
      /** Questions and approvals pending there; an approval is answered there. */
      readonly pendingRequestCount: number;
      readonly pendingApproval: OrchestratorMcpDelegateTaskResult["pendingApproval"];
      /** The live questions among them, which `t3_pending_request` with that environment answers. */
      readonly pendingQuestionRequestIds: ReadonlyArray<RuntimeRequestId>;
    } | null>;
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
  const digest = yield* Digest.Digest;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;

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
      const parent = yield* threads.getThreadRecords(scope.thread.threadId, ["runs"]).pipe(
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
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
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
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      const launched = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_thread_launch, target.environmentId, {
          projectId,
          title,
          modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
          ...(interactionMode === undefined ? {} : { interactionMode }),
          // A remote worktree branches from the peer project's default branch, fetching only its configured remote.
          ...(input.isolation === "worktree"
            ? { workspaceStrategy: { type: "worktree" as const, startFromOrigin: true } }
            : {}),
          message: task,
          clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
          // The thread there shows it is this thread's subagent, with a way back.
          delegatedFrom: {
            environmentId: hereId,
            threadId: parent.thread.id,
            title: parent.thread.title,
          },
        })
        .pipe(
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
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
      );
      const remoteChild: OrchestrationV2RemoteTaskChild = {
        environmentId: target.environmentId,
        threadId: launched.threadId,
        label: link?.label ?? target.environmentId,
        title,
        ...(launched.runId === null ? {} : { runId: launched.runId }),
      };
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId: scope.thread.threadId,
          parentRunId: parentRun.id,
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
    },
  );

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
      const original = parent?.subagents.find(
        (task) => isThere(task) && task.remoteChild?.runId !== sent.runId,
      );
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        original?.remoteChild === undefined ||
        original.model === null ||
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
          ...(original.title === null ? {} : { title: original.title }),
          driver: original.driver,
          modelSelection: { instanceId: original.providerInstanceId, model: original.model },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: original.remoteChild.label,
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
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    {
      stoppedThere,
      stopCount,
      executedModel,
      disposeDelivery,
      stopScope,
      cancelKey,
    }: {
      readonly stoppedThere?: "ran-out" | "stopped";
      readonly stopCount?: number | undefined;
      readonly executedModel?: string | undefined;
      readonly disposeDelivery?: true;
      readonly stopScope?: "run";
      readonly cancelKey?: string;
    } = {},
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
        ...(executedModel === undefined ? {} : { executedModel }),
        ...(disposeDelivery === undefined ? {} : { disposeDelivery }),
        ...(stopScope === undefined ? {} : { stopScope }),
        ...(cancelKey === undefined ? {} : { cancelKey }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  // A cancel stops the run there before it records the task here, and that stop ends the
  // follower's wait. The follower holds its own result until the cancel has recorded, so the
  // caller that cancelled is never woken by the run its stop ended.
  const cancelling = new Map<NodeId, { count: number; readonly done: Deferred.Deferred<void> }>();
  const whileCancelling = <A, E>(taskId: NodeId, cancel: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const held = cancelling.get(taskId) ?? { count: 0, done: Deferred.makeUnsafe<void>() };
        held.count += 1;
        cancelling.set(taskId, held);
        return held;
      }),
      () => cancel,
      (held) =>
        Effect.suspend(() => {
          held.count -= 1;
          if (held.count > 0) return Effect.void;
          cancelling.delete(taskId);
          return Deferred.succeed(held.done, undefined);
        }),
    );
  /** `complete` for a result the follower read there, after any cancel of the task in flight. */
  const report: typeof complete = (parentThreadId, taskId, ...result) =>
    Effect.suspend(() => {
      const held = cancelling.get(taskId);
      return held === undefined
        ? complete(parentThreadId, taskId, ...result)
        : Deferred.await(held.done).pipe(Effect.andThen(report(parentThreadId, taskId, ...result)));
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
  const stopThere = (scope: ThreadScope, remote: OrchestrationV2RemoteTaskChild, key: string) =>
    forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        stop: true,
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);

  // A launch uses the same ID for its thread and initial message. Older rows
  // can lack the run ID. Never substitute the thread's current turn.
  const legacyLaunchRun = Effect.fn("RemoteDelegation.legacyLaunchRun")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const { items } = yield* forwarding.readThread(scope, remote.environmentId, {
      threadId: remote.threadId,
      afterPosition: -1,
      limit: 1,
      runLimit: 1,
      maxCharsPerItem: 1,
    });
    const first = items[0];
    if (
      first?.runId == null ||
      first.messageId !== MessageId.make(remote.threadId) ||
      first.createdBy !== "agent"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "run_not_found",
        message: "This older task has no identifiable launch run. Check the linked thread.",
      });
    }
    return first.runId;
  });

  /**
   * Always names the run. Only a peer that checks ownership under its lock can also
   * stop the thread for a task with no sibling. A refusal fails the stop, so it is sent again.
   * With no `key` each send is its own command there, so no recorded refusal answers the next.
   * A run that had already ended succeeds with how it ended: no sign that this stop ended it.
   */
  const stopRunThere = Effect.fn("RemoteDelegation.stopRunThere")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key?: string,
    reason?: string,
  ) {
    const runId = remote.runId ?? (yield* legacyLaunchRun(scope, remote));
    const result = yield* forwarding.interruptThread(
      { ...scope, linkedTaskStop: scope.linkedTaskStop ?? "run" },
      remote.environmentId,
      {
        threadId: remote.threadId,
        runId,
        ...(reason === undefined ? {} : { reason }),
        ...(key === undefined ? {} : { clientRequestId: `${key}:${remote.threadId}` }),
      },
    );
    // Older peers ignore the stop's scope and report only the original run.
    if (!result.checkedRestarts) {
      // The newest page only: a task item older than that page is not seen.
      const { thread, items } = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: "activity",
        limit: 100,
        runLimit: 1,
        maxCharsPerItem: 1,
      });
      // After a run that had ended, a different active run could be its continuation or
      // unrelated work. Never guess which one to stop.
      if (
        result.status !== "interrupt_requested" &&
        thread.activeRunId !== null &&
        thread.activeRunId !== runId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "This peer cannot confirm whether the run restarted. Update the linked server to confirm the stop.",
        });
      }
      // Stopping the run there leaves its own tasks running, so the stop stays owed.
      if (
        items.some(
          (item) =>
            item.type === "subagent" &&
            item.visibility === "local" &&
            item.sourceThreadId === remote.threadId &&
            item.runId === runId &&
            (item.status === "pending" || item.status === "running" || item.status === "waiting"),
        )
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "This peer stopped the run but not its tasks. Update the linked server to stop them with it.",
        });
      }
    }
    if (result.status === "interrupt_requested") return;
    return result.status;
  });

  /**
   * After a disconnect, even a recent run may have finished and given way to a user turn.
   * Only parent Stop can cover that later work. A named interrupt follows restarts there.
   */
  const stopsRunAlone = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId,
    action: "cancel" | "parent-stop",
  ) =>
    forwarding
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
              ((action === "cancel" && read.thread.activeRunId !== null) ||
                !read.recentRuns.some((run) => run.runId === runId))),
        ),
      );

  /**
   * What one `task_cancel` did there, kept here as command receipts under the request itself:
   * `run` before a stop that names the task's run alone is sent, `stopped` once its stop
   * reached the thread. The same request reads them when it is sent again, also after a
   * restart, when the task's own state no longer says what its first send did.
   */
  const cancelNote = (threadId: ThreadId, request: string, note: "run" | "stopped") => {
    const commandId = CommandId.make(`command:remote-task-cancel:${note}:${request}`);
    return {
      kept: receipts.getByCommandId(commandId).pipe(Effect.map(Option.isSome)),
      keep: DateTime.now.pipe(
        Effect.flatMap((acceptedAt) =>
          receipts.insertIfAbsent({
            commandId,
            threadId,
            commandType: "delegated_task.remote.cancel",
            acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          }),
        ),
        Effect.asVoid,
      ),
    };
  };

  // A thread stop would also interrupt or hold a follow-up recorded while the peer was away.
  const hasLiveSibling = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
  ) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { omitSettledSubagents: true })
      .pipe(
        Effect.map(({ subagents }) =>
          subagents.some(
            (other) =>
              other.id !== taskId &&
              other.result === null &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              other.remoteChild.runId !== remote.runId,
          ),
        ),
      );

  // An offline cancel can claim a warning before the peer confirms. Withdraw it only
  // after confirmation. Use a fresh command so a refused withdrawal can be retried.
  const disposeDelivery = (task: OrchestrationV2Subagent) =>
    random.uuidV4().pipe(
      Effect.flatMap((attempt) =>
        threads.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make(`command:remote-task-cancel-delivery:${task.id}:${attempt}`),
          parentThreadId: task.threadId,
          taskId: task.id,
        }),
      ),
    );

  const stopTaskThere = Effect.fn("RemoteDelegation.stopTaskThere")(function* (
    scope: ThreadScope,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const { cancelKey, runId } = remote;
    const parentId = scope.thread.threadId;
    const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
    const key = cancelKey ?? (runId === undefined ? count : `${count}:${runId}`);
    // A row Stop can be retried with a fresh command after a refusal. It never widens.
    if (cancelKey === undefined && remote.stopScope === "run") {
      return yield* stopRunThere(scope, remote);
    }
    const stopped = cancelKey === undefined ? undefined : cancelNote(parentId, key, "stopped");
    if (stopped && (yield* stopped.kept)) return true;
    const run = cancelKey === undefined ? undefined : cancelNote(parentId, key, "run");
    if (
      runId === undefined
        ? cancelKey !== undefined
        : remote.stopScope === "run" ||
          (run && (remote.answeringRunId !== undefined || (yield* run.kept))) ||
          (yield* stopsRunAlone(
            scope,
            remote,
            runId,
            cancelKey === undefined ? "parent-stop" : "cancel",
          )) ||
          (run && (yield* hasLiveSibling(parentId, taskId, remote)))
    ) {
      if (run) yield* run.keep;
      const ended = yield* stopRunThere(scope, remote, key);
      if (ended !== undefined) return;
    } else if (cancelKey !== undefined && runId !== undefined) {
      const ended = yield* stopRunThere({ ...scope, linkedTaskStop: "thread" }, remote, key);
      if (ended !== undefined) return;
    } else {
      yield* stopThere(scope, remote, key);
    }
    if (stopped) {
      yield* stopped.keep;
      return true;
    }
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
            yield* report(parentThreadId, taskId, "failed", reason, {
              stoppedThere: "stopped",
              stopCount,
            });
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
              yield* report(parentThreadId, taskId, "failed", result);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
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
        const confirmed = yield* stopTaskThere(scope, taskId, remote).pipe(
          answeredBeforeStopTimeout,
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchTags({
            OrchestratorMcpFailure: (error) =>
              isModeRefusal(error)
                ? Effect.logWarning("A linked environment refused to stop a delegated task", {
                    taskId,
                    reason: error.message,
                  }).pipe(Effect.as("refused" as const))
                : Effect.fail(error),
          }),
        );
        if (
          confirmed === true &&
          task.status === "cancelled" &&
          task.completionDelivery?.state !== "disposed"
        ) {
          yield* disposeDelivery(task);
        }
        yield* complete(
          parentThreadId,
          taskId,
          confirmed === "refused" ? "failed" : terminalStatus(task.status),
          confirmed === "refused"
            ? "The linked server refused the stop. The task may still be running."
            : task.result,
          { stoppedThere: "stopped", stopCount: remote.stopCount },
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
        remote.runId === undefined
          ? scope
          : {
              ...scope,
              linkedTaskWait: ThreadManagement.linkedTaskProgress(
                remote.answeringRunId ?? remote.runId,
                remote.pendingRequest,
              ),
            },
        remote.environmentId,
        {
          threadId: remote.threadId,
          ...(remote.runId === undefined ? {} : { runId: remote.runId }),
          // Check a queued run again soon to see it start. Older peers wait only for completion.
          timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          // A thread there whose run ended may still be waiting on its own
          // tasks to wake it for the answer, which a task here waits for too.
          // An older peer ignores this and reports the run alone.
          untilDelegatedWorkSettled: true,
        },
      )
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.timedOut || waited.pendingRequest !== undefined) {
      const pendingRequest =
        waited.pendingRequest === undefined
          ? remote.pendingRequest
          : (waited.pendingRequest ?? undefined);
      const answeringRunId =
        waited.pendingRequest === undefined
          ? remote.answeringRunId
          : waited.runId !== remote.runId
            ? (waited.runId ?? undefined)
            : undefined;
      if (
        (pending && waited.status !== "queued") ||
        pendingRequest !== remote.pendingRequest ||
        answeringRunId !== remote.answeringRunId
      ) {
        yield* threads
          .dispatch({
            type: "delegated_task.remote.start",
            commandId: CommandId.make(
              `command:remote-task-progress:${taskId}:${yield* random.uuidV4()}`,
            ),
            ...(pendingRequest === undefined ? {} : { pendingRequest }),
            ...(answeringRunId === undefined ? {} : { answeringRunId }),
            parentThreadId,
            taskId,
          })
          .pipe(
            // A result or a cancel recorded meanwhile ended it here first.
            Effect.catch((error) =>
              readTask(parentThreadId, taskId).pipe(
                Effect.flatMap(({ task }) =>
                  task?.result !== null ? Effect.void : Effect.fail(error),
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
      yield* report(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        { stoppedThere: "ran-out" },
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
    yield* report(
      parentThreadId,
      taskId,
      terminalStatus(resultRun.status),
      result.text ?? noReply,
      {
        stoppedThere: "ran-out",
        executedModel: result.executedModel,
      },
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

  const following = new Map<NodeId, { again: boolean }>();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (parentThreadId: ThreadId, taskId: NodeId) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        running.again = true;
        return Effect.void;
      }
      const state = { again: false };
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
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const runId = remote.runId;
      const there = followScope(scope.thread, remote);
      // One request is one caller's key for one task: tasks that share a thread there are
      // cancelled apart. Hashed, so no task id or key is too long to name a stop there.
      const key = yield* digest
        .digest(
          Digest.sha256,
          new TextEncoder().encode(
            `${scope.requestNamespace}\n${task.id}\n${input.clientRequestId ?? (yield* random.uuidV4())}`,
          ),
        )
        .pipe(
          Effect.map((hash) => `cancel:${Hex.encode(hash)}`),
          Effect.orDie,
        );
      // A cancel that cannot be recorded here fails. The cause goes to the log, and the caller
      // retries: the same clientRequestId stops nothing again there.
      const recorded = <A, E>(record: Effect.Effect<A, E>) =>
        record.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.cancel-record-failed", {
              taskId: task.id,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to record the cancellation.",
              }),
          ),
        );
      // Only a key the caller chose can be sent again, so only that one keeps notes.
      const notes =
        input.clientRequestId === undefined
          ? undefined
          : {
              run: cancelNote(task.threadId, key, "run"),
              stopped: cancelNote(task.threadId, key, "stopped"),
            };
      // An earlier send of this request reached the thread there: nothing is sent again, so
      // what is left is finished here even while the other machine is away.
      const reached = notes !== undefined && (yield* recorded(notes.stopped.kept));
      // An earlier send named the task's run alone, and so does every repeat: by now that run
      // has ended, and stopping its thread would stop another task's run.
      let runAlone =
        runId === undefined ||
        (!reached && notes !== undefined && (yield* recorded(notes.run.kept)));
      // A follow-up on the same linked thread has its own task. Even when this run is active
      // or already finished, a thread stop would also interrupt or hold that sibling.
      if (!reached && !runAlone && runId !== undefined) {
        runAlone =
          remote.answeringRunId !== undefined ||
          (yield* recorded(hasLiveSibling(task.threadId, task.id, remote)));
        if (runAlone && notes !== undefined) yield* recorded(notes.run.keep);
      }
      // A named run that ended before this cancel keeps its result and wake. A thread
      // stop is always recorded there, even if there was no active run.
      const stopRequest = Effect.gen(function* () {
        if (!runAlone && runId !== undefined) {
          if (
            (yield* stopsRunAlone(there, remote, runId, "cancel").pipe(
              // A task still pending here was last seen queued there behind other runs,
              // so with no status read it still names its run alone.
              Effect.catchIf(
                () => task.status === "pending",
                () => Effect.succeed(true),
              ),
            )) ||
            // A sibling may have been recorded during the peer read.
            (yield* hasLiveSibling(task.threadId, task.id, remote))
          ) {
            // Kept before the stop is sent, so no repeat can find it sent and unkept.
            if (notes !== undefined) yield* notes.run.keep;
            runAlone = true;
          } else if (notes !== undefined) {
            // Another send of this request may have named the run and ended it since.
            runAlone = yield* notes.run.kept;
          }
        }
        return yield* stopRunThere(
          { ...there, linkedTaskStop: runAlone ? "run" : "thread" },
          remote,
          key,
          reason,
        );
      }).pipe(answeredBeforeStopTimeout);
      const keepStopped = reached || notes === undefined ? Effect.void : notes.stopped.keep;
      if (task.result !== null) {
        const delivery = task.completionDelivery?.state;
        // Its result still waits to wake the caller, and no stop is owed there for its follower
        // to send. Only a stop known to have reached the thread withdraws that wake: a run that
        // ended by itself says nothing of this stop, so one that could not be sent fails the cancel.
        const mustReach =
          delivery !== "acknowledged" &&
          delivery !== "delivered" &&
          delivery !== "disposed" &&
          (remote.stoppedThere === true ||
            (task.status !== "cancelled" && task.status !== "interrupted"));
        const stopped =
          reached ||
          (yield* stopRequest.pipe(
            // A run found already ended was not ended by this stop, so its result keeps its wake.
            Effect.map((ended) => ended === undefined),
            Effect.catchCause((cause) =>
              mustReach
                ? recorded(Effect.failCause(cause))
                : // Best effort: the result stands whether or not the stop gets there.
                  Effect.logWarning("remote-delegation.cancel-stop-failed", {
                    taskId: task.id,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          ));
        if (stopped) {
          yield* recorded(
            keepStopped.pipe(
              Effect.andThen(
                // Recorded already, or a Stop here owes another: one after the result, or the one
                // that ended the task as interrupted. That one is its follower's to send: the
                // thread there answers a repeat of this request without stopping again. Only the
                // stop a cancel that never reached there left owed is this request's to record.
                remote.stoppedThere !== undefined || task.status === "interrupted"
                  ? Effect.void
                  : complete(task.threadId, task.id, terminalStatus(task.status), task.result, {
                      stoppedThere: "stopped",
                      stopCount: remote.stopCount,
                    }),
              ),
              Effect.andThen(
                task.completionDelivery?.state === "disposed" ? Effect.void : disposeDelivery(task),
              ),
            ),
          );
        }
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      return yield* whileCancelling(
        task.id,
        Effect.gen(function* () {
          // A link that is gone or a machine that is down still cancels the task
          // here; its follower keeps trying to stop it there, across restarts.
          // What the stop came to: `ended` when it named a run that had already ended there,
          // `unstopped` when it could not be sent, neither once it reached the thread.
          const sentAt = DateTime.toEpochMillis(yield* DateTime.now);
          const { ended, unstopped } = reached
            ? { ended: undefined, unstopped: undefined }
            : yield* recorded(
                Effect.gen(function* () {
                  const ended = yield* stopRequest;
                  if (ended === undefined) yield* keepStopped;
                  return { ended, unstopped: undefined };
                }).pipe(
                  Effect.catchTags({
                    OrchestratorMcpFailure: (error) =>
                      Effect.succeed({ ended: undefined, unstopped: error.message }),
                  }),
                ),
              );
          if (ended !== undefined) {
            // Send now and result wakes can leave the task waiting on another live run.
            // Cancel that wait locally. A finished answer still belongs to the follower.
            // The stop and this read share one `STOP_REPLY_TIMEOUT`. Out of time, the run reads as
            // unknown: the cancel fails and leaves the task's result for its retry.
            const budget = Duration.toMillis(STOP_REPLY_TIMEOUT);
            // Capped, so a wall clock set back never lengthens it.
            const left = Math.min(
              budget,
              Math.max(0, budget - (DateTime.toEpochMillis(yield* DateTime.now) - sentAt)),
            );
            const answer =
              remote.answeringRunId === undefined && remote.pendingRequest !== "user_only_input"
                ? undefined
                : yield* runState(scope, task).pipe(
                    Effect.timeoutOrElse({
                      duration: Duration.millis(left),
                      orElse: () => Effect.succeed(null),
                    }),
                  );
            if (answer === null) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to check the run answering this task. Retry the cancellation.",
              });
            }
            if (!answer?.active && answer?.status !== "queued") {
              return {
                taskId: task.id,
                status: terminalStatus(ended),
              } satisfies OrchestratorMcpTaskCancelResult;
            }
            yield* recorded(keepStopped);
          }
          const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
          // A stop that reached the thread there ends the task with no wake. One that did not
          // still wakes the caller, which was told only that the cancel was requested, and the
          // stop its follower then owes names what this one named.
          yield* recorded(
            complete(
              task.threadId,
              task.id,
              "cancelled",
              unstopped === undefined
                ? cancelled
                : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
              unstopped === undefined
                ? { stoppedThere: "stopped", stopCount: remote.stopCount, disposeDelivery: true }
                : { cancelKey: key, ...(runAlone ? { stopScope: "run" } : {}) },
            ),
          );
          // The run there ended and was recorded before this cancel was: its result stands.
          if (unstopped === undefined) {
            yield* recorded(
              readTask(task.threadId, task.id).pipe(
                Effect.flatMap((read) =>
                  read.task?.completionDelivery?.state === "disposed"
                    ? Effect.void
                    : disposeDelivery(task),
                ),
              ),
            );
          }
          return {
            taskId: task.id,
            status: "cancel_requested",
          } satisfies OrchestratorMcpTaskCancelResult;
        }),
      );
    },
  );

  const runState = Effect.fn("RemoteDelegation.runState")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      // A restart there cuts the task's run and continues it as a new one, which is then the
      // task's, as the wait there follows it. Runs list newest first, so the earliest
      // continuation is the last match; an older peer names none and the run stays the task's.
      let runId = remote.answeringRunId ?? remote.runId;
      for (let hops = 0; hops < read.recentRuns.length; hops++) {
        const next = read.recentRuns.findLast((run) => run.restartContinuationOfRunId === runId);
        if (next === undefined) break;
        runId = next.runId;
      }
      const status = read.recentRuns.find((run) => run.runId === runId)?.status ?? null;
      // Runtime requests belong to the active run. A user-only link card can outlive it.
      const blocks = read.thread.activeRunId === runId;
      const cards = read.thread.pendingUserInputRunIds?.filter((id) => id === runId).length ?? 0;
      return {
        status,
        active: blocks || cards > 0,
        pendingRequestCount:
          cards +
          (blocks ? (read.thread.blockingRequestCount ?? read.thread.pendingRequestCount) : 0),
        pendingApproval:
          blocks && read.thread.pendingApproval?.runId === runId
            ? read.thread.pendingApproval
            : null,
        pendingQuestionRequestIds: blocks ? (read.thread.pendingQuestionRequestIds ?? []) : [],
      };
    },
    Effect.orElseSucceed(() => null),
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
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          open,
          ({ parentThreadId, taskId }) => followOne(parentThreadId, taskId),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({ delegate, followUp, cancel, runState, start });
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
