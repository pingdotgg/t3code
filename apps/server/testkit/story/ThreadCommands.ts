import {
  type CommandId,
  type MessageId,
  type ProjectId,
  type RunId,
  type RunAttemptId,
  type ScheduledTaskId,
  EnvironmentId,
  IsoDateTime,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  OrchestrationV2LinkedSender,
  OrchestrationV2Notification,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import { clip } from "./Match.ts";
import { StepFailed } from "./Report.ts";

export interface CommandContext {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly defaultModel: ModelSelection;
  readonly defaultProjectId: ProjectId;
  readonly nextCommandId: (prefix: string) => CommandId;
  readonly nextMessageId: (prefix: string) => MessageId;
}

type Built = Effect.Effect<OrchestrationV2ServerCommand, StepFailed>;

interface CommandBuilderBase {
  readonly _tag: "CommandBuilder";
  readonly label: string;
  readonly threadId: ThreadId;
  /** Binds a story alias to the thread this command created once it commits. */
  readonly bindAlias?: (
    stored: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) => { readonly alias: ThreadId; readonly threadId: ThreadId } | undefined;
}

/**
 * The runner resolves story aliases for `threadId` (and `peerId`) before calling `build`, so
 * builders only ever see real thread ids.
 */
export type CommandBuilder =
  | (CommandBuilderBase & {
      readonly peerId?: undefined;
      readonly build: (ctx: CommandContext, threadId: ThreadId) => Built;
    })
  | (CommandBuilderBase & {
      readonly peerId: ThreadId;
      readonly build: (ctx: CommandContext, threadId: ThreadId, peerId: ThreadId) => Built;
    });

export const projectionOf = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
) =>
  orchestrator
    .getThreadProjection(threadId)
    .pipe(Effect.mapError((cause) => new StepFailed({ message: `${threadId}: ${cause.message}` })));

const activeRunId = (projection: OrchestrationV2ThreadProjection): RunId | undefined =>
  projection.runs.findLast(
    (run) => run.status === "running" || run.status === "starting" || run.status === "waiting",
  )?.id ?? projection.runs.at(-1)?.id;

const queuedRunId = (
  projection: OrchestrationV2ThreadProjection,
  indexOrRunId: number | RunId,
): RunId | undefined =>
  typeof indexOrRunId === "number"
    ? projection.runs
        .filter((run) => run.status === "queued")
        .toSorted(
          (left, right) =>
            (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
        )[indexOrRunId]?.id
    : indexOrRunId;

const orFail = <A>(value: A | undefined, message: string): Effect.Effect<A, StepFailed> =>
  value === undefined ? Effect.fail(new StepFailed({ message })) : Effect.succeed(value);

const delegatedTask = (
  projection: OrchestrationV2ThreadProjection,
  child: ThreadId | number,
  builder: string,
) =>
  orFail(
    typeof child === "number"
      ? projection.subagents[child]
      : projection.subagents.find((task) => task.childThreadId === child),
    `${builder}: no delegated task ${String(child)} on ${projection.thread.id}`,
  );

interface SendOptions {
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly modelSelection?: ModelSelection;
  readonly createdBy?: "user" | "agent";
  readonly creationSource?: "web" | "mcp" | "provider" | "server";
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly deliveryIntent?: "auto" | "steer" | "restart";
  readonly freshContext?: boolean;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly notification?: OrchestrationV2Notification;
  readonly explicitQueue?: true;
  readonly idleCompaction?: "onReturn";
  readonly outputSchema?: OrchestrationV2Run["outputSchema"];
}

const dispatchMessage = (
  ctx: CommandContext,
  threadId: ThreadId,
  prefix: string,
  text: string,
  dispatchMode: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" }
  >["dispatchMode"],
  options: SendOptions,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
  type: "message.dispatch",
  commandId: ctx.nextCommandId(prefix),
  threadId,
  messageId: ctx.nextMessageId(prefix),
  text,
  attachments: [...(options.attachments ?? [])],
  ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
  ...(options.senderThreadId === undefined ? {} : { senderThreadId: options.senderThreadId }),
  ...(options.linkedSender === undefined ? {} : { linkedSender: options.linkedSender }),
  ...(options.deliveryIntent === undefined ? {} : { deliveryIntent: options.deliveryIntent }),
  ...(options.freshContext === undefined ? {} : { freshContext: options.freshContext }),
  ...(options.scheduledTaskId === undefined ? {} : { scheduledTaskId: options.scheduledTaskId }),
  ...(options.notification === undefined ? {} : { notification: options.notification }),
  ...(options.explicitQueue === undefined ? {} : { explicitQueue: options.explicitQueue }),
  ...(options.idleCompaction === undefined ? {} : { idleCompaction: options.idleCompaction }),
  ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
  dispatchMode,
  createdBy: options.createdBy ?? "user",
  creationSource: options.creationSource ?? "web",
});

const quote = (text: string) => JSON.stringify(clip(text, 28));

/** Builders for server commands that fill ids and defaults from the story. */
export const Thread = {
  ref: (id: string): ThreadId => ThreadId.make(id.startsWith("thread:") ? id : `thread:${id}`),

  create: (
    threadId: ThreadId,
    options: {
      readonly title?: string;
      readonly modelSelection?: ModelSelection;
      readonly runtimeMode?: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode;
      readonly branch?: string;
      readonly worktreePath?: string;
      readonly captain?: boolean;
      readonly importedNativeThread?: Extract<
        OrchestrationV2Command,
        { type: "thread.create" }
      >["importedNativeThread"];
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.create (${options.title ?? threadId})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.create",
        commandId: ctx.nextCommandId("create"),
        threadId: tid,
        projectId: ctx.defaultProjectId,
        title: options.title ?? tid,
        modelSelection: options.modelSelection ?? ctx.defaultModel,
        runtimeMode: options.runtimeMode ?? "full-access",
        interactionMode: options.interactionMode ?? "default",
        branch: options.branch ?? null,
        worktreePath: options.worktreePath ?? null,
        ...(options.captain === undefined ? {} : { captain: options.captain }),
        ...(options.importedNativeThread === undefined
          ? {}
          : { importedNativeThread: options.importedNativeThread }),
        createdBy: "user",
        creationSource: "web",
      }),
  }),

  send: (threadId: ThreadId, text: string, options: SendOptions = {}): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `send ${quote(text)}`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed(
        dispatchMessage(ctx, tid, "send", text, { type: "start_immediately" }, options),
      ),
  }),

  continue: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "resume last interrupted or failed run",
    threadId,
    build: Effect.fn("Story.Thread.continue")(function* (ctx, tid) {
      const { runs } = yield* projectionOf(ctx.orchestrator, tid);
      const source = yield* orFail(
        runs.findLast((run) => run.status === "interrupted" || run.status === "failed"),
        `Thread.continue: ${tid} has no interrupted or failed run`,
      );
      return {
        ...dispatchMessage(ctx, tid, "continue", "", { type: "start_immediately" }, {}),
        manualContinuationOfRunId: source.id,
      };
    }),
  }),

  queue: (threadId: ThreadId, text: string, options: SendOptions = {}): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queue ${quote(text)}`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed(
        dispatchMessage(ctx, tid, "queue", text, { type: "queue_after_active" }, options),
      ),
  }),

  steer: (threadId: ThreadId, text: string, options: SendOptions = {}): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `steer ${quote(text)}`,
    threadId,
    build: Effect.fn("Story.Thread.steer")(function* (ctx, tid) {
      const runId = yield* orFail(
        activeRunId(yield* projectionOf(ctx.orchestrator, tid)),
        `Thread.steer: ${tid} has no run to steer`,
      );
      return dispatchMessage(
        ctx,
        tid,
        "steer",
        text,
        { type: "steer_active", targetRunId: runId },
        options,
      );
    }),
  }),

  restart: (threadId: ThreadId, text: string, options: SendOptions = {}): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `restart ${quote(text)}`,
    threadId,
    build: Effect.fn("Story.Thread.restart")(function* (ctx, tid) {
      const runId = yield* orFail(
        activeRunId(yield* projectionOf(ctx.orchestrator, tid)),
        `Thread.restart: ${tid} has no run to restart`,
      );
      return dispatchMessage(
        ctx,
        tid,
        "restart",
        text,
        { type: "restart_active", targetRunId: runId },
        options,
      );
    }),
  }),

  stop: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.stop",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({ type: "thread.stop", commandId: ctx.nextCommandId("stop"), threadId: tid }),
  }),

  stopSubagent: (parentThreadId: ThreadId, child: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `subagent.stop (${child})`,
    threadId: parentThreadId,
    peerId: child,
    build: Effect.fn("Story.Thread.stopSubagent")(function* (ctx, tid, childTid) {
      const projection = yield* projectionOf(ctx.orchestrator, tid);
      const subagent = yield* orFail(
        projection.subagents.find((candidate) => candidate.childThreadId === childTid),
        `Thread.stopSubagent: no subagent for ${childTid} on ${tid}`,
      );
      const runId = yield* orFail(
        subagent.runId ?? activeRunId(projection),
        `Thread.stopSubagent: subagent ${subagent.id} has no run on ${tid}`,
      );
      return {
        type: "subagent.stop" as const,
        commandId: ctx.nextCommandId("stop-subagent"),
        threadId: tid,
        runId,
        subagentId: subagent.id,
      };
    }),
  }),

  interrupt: (
    threadId: ThreadId,
    options: { readonly holdQueue?: boolean } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "run.interrupt",
    threadId,
    build: Effect.fn("Story.Thread.interrupt")(function* (ctx, tid) {
      const runId = yield* orFail(
        activeRunId(yield* projectionOf(ctx.orchestrator, tid)),
        `Thread.interrupt: ${tid} has no run to interrupt`,
      );
      return {
        type: "run.interrupt" as const,
        commandId: ctx.nextCommandId("interrupt"),
        threadId: tid,
        runId,
        ...(options.holdQueue === undefined ? {} : { holdQueue: options.holdQueue }),
      };
    }),
  }),

  startQueued: (threadId: ThreadId, indexOrRunId: number | RunId = 0): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-run.start (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.startQueued")(function* (ctx, tid) {
      const runId = yield* orFail(
        queuedRunId(yield* projectionOf(ctx.orchestrator, tid), indexOrRunId),
        `Thread.startQueued: no queued run ${String(indexOrRunId)} on ${tid}`,
      );
      return {
        type: "queued-run.start" as const,
        commandId: ctx.nextCommandId("start-queued"),
        threadId: tid,
        runId,
      };
    }),
  }),

  promoteQueued: (
    threadId: ThreadId,
    indexOrRunId: number | RunId = 0,
    options: {
      readonly unattended?: boolean;
      readonly restartForSkill?: "current" | RunAttemptId;
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-message.promote-to-steer (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.promoteQueued")(function* (ctx, tid) {
      const projection = yield* projectionOf(ctx.orchestrator, tid);
      const targetRunId = yield* orFail(
        activeRunId(projection),
        `Thread.promoteQueued: ${tid} has no active run`,
      );
      const queued = yield* orFail(
        queuedRunId(projection, indexOrRunId),
        `Thread.promoteQueued: no queued run ${String(indexOrRunId)} on ${tid}`,
      );
      return {
        type: "queued-message.promote-to-steer" as const,
        commandId: ctx.nextCommandId("promote-queued"),
        threadId: tid,
        queuedRunId: queued,
        targetRunId,
        ...(options.restartForSkill === undefined
          ? {}
          : {
              restartForSkillAttemptId:
                options.restartForSkill === "current"
                  ? (projection.runs.find((run) => run.id === targetRunId)?.activeAttemptId ??
                    undefined)
                  : options.restartForSkill,
            }),
        ...(options.unattended === undefined ? {} : { unattended: options.unattended }),
      };
    }),
  }),

  resumeQueue: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "queue.resume",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "queue.resume",
        commandId: ctx.nextCommandId("resume-queue"),
        threadId: tid,
      }),
  }),

  editQueued: (
    threadId: ThreadId,
    indexOrRunId: number | RunId,
    input: {
      readonly text: string;
      readonly modelSelection?: ModelSelection;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
    },
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-run.edit (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.editQueued")(function* (ctx, tid) {
      const runId = yield* orFail(
        queuedRunId(yield* projectionOf(ctx.orchestrator, tid), indexOrRunId),
        `Thread.editQueued: no queued run ${String(indexOrRunId)} on ${tid}`,
      );
      return {
        type: "queued-run.edit" as const,
        commandId: ctx.nextCommandId("edit-queued"),
        threadId: tid,
        runId,
        text: input.text,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        ...(input.attachments === undefined ? {} : { attachments: [...input.attachments] }),
      };
    }),
  }),

  cancelQueued: (threadId: ThreadId, indexOrRunId: number | RunId = 0): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-run.cancel (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.cancelQueued")(function* (ctx, tid) {
      const runId = yield* orFail(
        queuedRunId(yield* projectionOf(ctx.orchestrator, tid), indexOrRunId),
        `Thread.cancelQueued: no queued run ${String(indexOrRunId)} on ${tid}`,
      );
      return {
        type: "queued-run.cancel" as const,
        commandId: ctx.nextCommandId("cancel-queued"),
        threadId: tid,
        runId,
      };
    }),
  }),

  reorderQueued: (
    threadId: ThreadId,
    indexOrRunId: number | RunId,
    beforeIndexOrRunId: number | RunId,
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-run.reorder (${String(indexOrRunId)} before ${String(beforeIndexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.reorderQueued")(function* (ctx, tid) {
      const projection = yield* projectionOf(ctx.orchestrator, tid);
      const runId = yield* orFail(
        queuedRunId(projection, indexOrRunId),
        `Thread.reorderQueued: no queued run ${String(indexOrRunId)} on ${tid}`,
      );
      const beforeRunId = yield* orFail(
        queuedRunId(projection, beforeIndexOrRunId),
        `Thread.reorderQueued: no queued run ${String(beforeIndexOrRunId)} on ${tid}`,
      );
      return {
        type: "queued-run.reorder" as const,
        commandId: ctx.nextCommandId("reorder-queued"),
        threadId: tid,
        runId,
        beforeRunId,
      };
    }),
  }),

  settle: (
    threadId: ThreadId,
    options: { readonly expectedLatestRunIndex?: number } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.settle",
    threadId,
    build: Effect.fn("Story.Thread.settle")(function* (ctx, tid) {
      const expectedLatestRunId =
        options.expectedLatestRunIndex === undefined
          ? undefined
          : (yield* projectionOf(ctx.orchestrator, tid)).runs[options.expectedLatestRunIndex]?.id;
      return {
        type: "thread.settle" as const,
        commandId: ctx.nextCommandId("settle"),
        threadId: tid,
        ...(expectedLatestRunId === undefined ? {} : { expectedLatestRunId }),
      };
    }),
  }),

  autoSettle: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.auto-settle",
    threadId,
    build: Effect.fn("Story.Thread.autoSettle")(function* (ctx, tid) {
      const { thread } = yield* projectionOf(ctx.orchestrator, tid);
      return {
        type: "thread.auto-settle" as const,
        commandId: ctx.nextCommandId("auto-settle"),
        threadId: tid,
        snapshotAt: thread.updatedAt,
      };
    }),
  }),

  unsettle: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.unsettle",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.unsettle",
        commandId: ctx.nextCommandId("unsettle"),
        threadId: tid,
        reason: "user",
      }),
  }),

  snooze: (threadId: ThreadId, snoozedUntil: string): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.snooze (${snoozedUntil})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.snooze",
        commandId: ctx.nextCommandId("snooze"),
        threadId: tid,
        snoozedUntil,
      }),
  }),

  /** `as` names the child thread so later steps can address it before its id is known. */
  delegate: (
    parentThreadId: ThreadId,
    task: string,
    options: {
      readonly as?: ThreadId;
      readonly remoteChild?: OrchestrationV2RemoteTaskChild;
      readonly completionWake?: "always" | "settled_only";
    } = {},
  ): CommandBuilder => {
    const alias = options.as;
    return {
      _tag: "CommandBuilder",
      label: `delegated_task.request (${clip(task, 28)})`,
      threadId: parentThreadId,
      build: Effect.fn("Story.Thread.delegate")(function* (ctx, tid) {
        const parentRun = (yield* projectionOf(ctx.orchestrator, tid)).runs.at(-1);
        if (parentRun === undefined || parentRun.rootNodeId === null) {
          return yield* new StepFailed({
            message: `Thread.delegate: ${tid} has no run with a root node`,
          });
        }
        const request = {
          commandId: ctx.nextCommandId("delegate"),
          parentThreadId: tid,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task,
          modelSelection: ctx.defaultModel,
          completionWake: options.completionWake ?? "always",
        } as const;
        if (options.remoteChild !== undefined) {
          return {
            ...request,
            type: "delegated_task.remote.request" as const,
            driver: ProviderDriverKind.make("remote"),
            remoteChild: options.remoteChild,
          };
        }
        return {
          ...request,
          type: "delegated_task.request" as const,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
        };
      }),
      ...(alias === undefined
        ? {}
        : {
            bindAlias: (stored) => {
              for (const { event } of stored) {
                if (event.type === "subagent.updated" && event.payload.childThreadId !== null) {
                  return { alias, threadId: event.payload.childThreadId };
                }
              }
              return undefined;
            },
          }),
    };
  },

  completeRemoteDelegated: (
    parentThreadId: ThreadId,
    index: number,
    remoteResultRunId: RunId,
    result: string,
    openQuestionRequestIds?: ReadonlyArray<RuntimeRequestId>,
  ): CommandBuilder =>
    delegatedTaskCommand("completeRemote", parentThreadId, index, (ctx, projection, taskId) =>
      Effect.succeed({
        type: "delegated_task.remote.complete" as const,
        commandId: ctx.nextCommandId("complete-remote"),
        parentThreadId: projection.thread.id,
        taskId,
        status: "completed" as const,
        result,
        remoteResultRunId,
        ...(openQuestionRequestIds === undefined ? {} : { openQuestionRequestIds }),
        stoppedThere: "ran-out" as const,
      }),
    ),

  acknowledgeDelegated: (parentThreadId: ThreadId, child: ThreadId | number = 0): CommandBuilder =>
    delegatedTaskCommand("acknowledge", parentThreadId, child, (ctx, projection, taskId) =>
      orFail(
        projection.runs.at(-1)?.id,
        `Thread.acknowledgeDelegated: ${projection.thread.id} has no run`,
      ).pipe(
        Effect.map((observedByRunId) => ({
          type: "delegated_task.completion-delivery.acknowledge" as const,
          commandId: ctx.nextCommandId("ack-delegated"),
          parentThreadId: projection.thread.id,
          taskId,
          observedByRunId,
        })),
      ),
    ),

  disposeDelegated: (parentThreadId: ThreadId, child: ThreadId | number = 0): CommandBuilder =>
    delegatedTaskCommand("dispose", parentThreadId, child, (ctx, projection, taskId) =>
      Effect.succeed({
        type: "delegated_task.completion-delivery.dispose" as const,
        commandId: ctx.nextCommandId("dispose-delegated"),
        parentThreadId: projection.thread.id,
        taskId,
      }),
    ),

  setDelegatedWakePolicy: (
    parentThreadId: ThreadId,
    child: ThreadId | number = 0,
    completionWake: "always" | "settled_only" = "always",
  ): CommandBuilder =>
    delegatedTaskCommand("wake-policy", parentThreadId, child, (ctx, projection, taskId) =>
      Effect.succeed({
        type: "delegated_task.wake-policy" as const,
        commandId: ctx.nextCommandId("wake-policy"),
        parentThreadId: projection.thread.id,
        taskId,
        completionWake,
      }),
    ),

  respond: (
    threadId: ThreadId,
    requestId: string,
    input: {
      readonly decision?: ProviderApprovalDecision;
      readonly answers?: ProviderUserInputAnswers;
      readonly feedback?: string;
    },
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `runtime-request.respond (${requestId})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "runtime-request.respond",
        commandId: ctx.nextCommandId("respond"),
        threadId: tid,
        requestId: RuntimeRequestId.make(requestId),
        ...input,
      }),
  }),

  setModel: (threadId: ThreadId, modelSelection: ModelSelection): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `setModel (${modelSelection.instanceId}/${modelSelection.model})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.model-selection.set",
        commandId: ctx.nextCommandId("set-model"),
        threadId: tid,
        modelSelection,
      }),
  }),

  setRuntimeMode: (threadId: ThreadId, runtimeMode: RuntimeMode): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `setRuntimeMode (${runtimeMode})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.runtime-mode.set",
        commandId: ctx.nextCommandId("set-runtime-mode"),
        threadId: tid,
        runtimeMode,
      }),
  }),

  switchProvider: (threadId: ThreadId, modelSelection: ModelSelection): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `provider.switch (${modelSelection.instanceId}/${modelSelection.model})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "provider.switch",
        commandId: ctx.nextCommandId("switch-provider"),
        threadId: tid,
        modelSelection,
      }),
  }),

  watchPr: (threadId: ThreadId, number: number): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `watchPr (#${number})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.pull-request.watch",
        commandId: ctx.nextCommandId("watch-pr"),
        threadId: tid,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        watching: true,
        link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
      }),
  }),

  /** What the pull request watch reactor records after it read the host. */
  prNews: (
    threadId: ThreadId,
    number: number,
    text: string,
    options: {
      readonly outcome: "failed" | "completed" | "updated";
      readonly checksPending?: boolean;
      readonly headSha?: string;
      readonly includesRemarks?: true;
      /** The read ends the watch, as a merge does. */
      readonly ended?: true;
    },
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `prNews (#${number}: ${quote(text)})`,
    threadId,
    build: (ctx, tid) =>
      projectionOf(ctx.orchestrator, tid).pipe(
        Effect.flatMap(({ thread }) => {
          const watch = thread.pullRequests?.find((link) => link.number === number)?.watch;
          return orFail(watch, `prNews: #${number} is not watched on ${tid}`);
        }),
        Effect.map((watch) => ({
          type: "thread.pull-request-watch.sync" as const,
          commandId: ctx.nextCommandId("pr-news"),
          threadId: tid,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number,
          startedAt: watch.startedAt,
          watch: options.ended
            ? null
            : {
                ...watch,
                headSha: options.headSha ?? watch.headSha,
                checksPending: options.checksPending ?? false,
              },
          wake: {
            messageId: ctx.nextMessageId("pr-news"),
            text,
            ...(options.includesRemarks && { includesRemarks: true }),
            notification: {
              source: { kind: "monitor" as const },
              outcome: options.outcome,
              summary: text.slice(0, 100),
            },
          },
        })),
      ),
  }),

  /** What a push by the agent records before the watch reads the new head. */
  pushPr: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "pushPr",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: ctx.nextCommandId("push-pr"),
        threadId: tid,
      }),
  }),

  unwatchPr: (threadId: ThreadId, number: number): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `unwatchPr (#${number})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.pull-request.watch",
        commandId: ctx.nextCommandId("unwatch-pr"),
        threadId: tid,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        watching: false,
        link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
      }),
  }),

  visit: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.visit",
    threadId,
    build: (ctx, tid) =>
      DateTime.now.pipe(
        Effect.map((now) => ({
          type: "thread.visit" as const,
          commandId: ctx.nextCommandId("visit"),
          threadId: tid,
          visitedAt: IsoDateTime.make(DateTime.formatIso(now)),
          opened: true,
        })),
      ),
  }),

  markUnread: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.mark-unread",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.mark-unread",
        commandId: ctx.nextCommandId("mark-unread"),
        threadId: tid,
      }),
  }),

  /** The thread's move to another machine is done, and it goes on there. */
  movedAway: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.handoff.update (departed)",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.handoff.update",
        commandId: ctx.nextCommandId("moved-away"),
        threadId: tid,
        expected: null,
        handoff: {
          state: "departed",
          handoffId: "move",
          environmentId: EnvironmentId.make("box"),
          label: "Box",
          threadId: tid,
        },
      }),
  }),

  archive: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.archive",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.archive",
        commandId: ctx.nextCommandId("archive"),
        threadId: tid,
      }),
  }),

  unarchive: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.unarchive",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.unarchive",
        commandId: ctx.nextCommandId("unarchive"),
        threadId: tid,
      }),
  }),

  delete: (
    threadId: ThreadId,
    options: { readonly onlyIfUnused?: boolean } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: options.onlyIfUnused === true ? "thread.delete (onlyIfUnused)" : "thread.delete",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.delete",
        commandId: ctx.nextCommandId("delete"),
        threadId: tid,
        ...(options.onlyIfUnused === undefined ? {} : { onlyIfUnused: options.onlyIfUnused }),
      }),
  }),

  fork: (
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    options: { readonly title?: string; readonly sideChat?: boolean } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `${options.sideChat === true ? "sideChat" : "thread.fork"} (${sourceThreadId} → ${targetThreadId})`,
    threadId: targetThreadId,
    peerId: sourceThreadId,
    build: (ctx, target, source) =>
      Effect.succeed({
        type: "thread.fork",
        commandId: ctx.nextCommandId("fork"),
        sourceThreadId: source,
        targetThreadId: target,
        sourcePoint: { type: "latest_stable" },
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.sideChat === undefined ? {} : { sideChat: options.sideChat }),
        createdBy: "user",
        creationSource: "web",
      }),
  }),

  /** What a captain's `message_user` call does with its `question`. */
  askUser: (
    threadId: ThreadId,
    question: string,
    choices: ReadonlyArray<string>,
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `captain_question.record ${quote(question)}`,
    threadId,
    build: Effect.fnUntraced(function* (ctx, tid) {
      const runId = yield* orFail(
        activeRunId(yield* projectionOf(ctx.orchestrator, tid)),
        "a captain asks from a running turn",
      );
      return {
        type: "captain_question.record" as const,
        commandId: ctx.nextCommandId("ask-user"),
        threadId: tid,
        runId,
        question,
        choices,
      };
    }),
  }),

  /** What a captain's `user_status_update` call does. */
  setStatus: (threadId: ThreadId, status: string): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `captain_status.record ${quote(status)}`,
    threadId,
    build: Effect.fnUntraced(function* (ctx, tid) {
      const runId = yield* orFail(
        activeRunId(yield* projectionOf(ctx.orchestrator, tid)),
        "a captain sets its status from a running turn",
      );
      return {
        type: "captain_status.record" as const,
        commandId: ctx.nextCommandId("set-status"),
        threadId: tid,
        runId,
        status,
      };
    }),
  }),

  /** Answers the thread's open question. */
  answer: (threadId: ThreadId, answer: string): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `answer ${quote(answer)}`,
    threadId,
    build: Effect.fnUntraced(function* (ctx, tid) {
      const projection = yield* projectionOf(ctx.orchestrator, tid);
      const request = yield* orFail(
        projection.runtimeRequests.find((candidate) => candidate.status === "pending"),
        "an open question to answer",
      );
      return {
        type: "runtime-request.respond" as const,
        commandId: ctx.nextCommandId("answer"),
        threadId: tid,
        requestId: request.id,
        answers: { question: answer },
        createdBy: "user" as const,
        creationSource: "web" as const,
      };
    }),
  }),

  captain: (threadId: ThreadId, captain: boolean): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.captain.set (${String(captain)})`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.captain.set",
        commandId: ctx.nextCommandId("captain"),
        threadId: tid,
        captain,
      }),
  }),

  moveToCaptain: (threadId: ThreadId, captainThreadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.captain.assign (${threadId} → ${captainThreadId})`,
    threadId,
    peerId: captainThreadId,
    build: (ctx, tid, captain) =>
      Effect.succeed({
        type: "thread.captain.assign",
        commandId: ctx.nextCommandId("move-to-captain"),
        threadId: tid,
        captainThreadId: captain,
      }),
  }),

  removeFromCaptain: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.captain.assign (none)",
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "thread.captain.assign",
        commandId: ctx.nextCommandId("remove-from-captain"),
        threadId: tid,
        captainThreadId: null,
      }),
  }),

  mergeBack: (sourceThreadId: ThreadId, targetThreadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.merge_back (${sourceThreadId} → ${targetThreadId})`,
    threadId: targetThreadId,
    peerId: sourceThreadId,
    build: (ctx, target, source) =>
      Effect.succeed({
        type: "thread.merge_back",
        commandId: ctx.nextCommandId("merge-back"),
        sourceThreadId: source,
        targetThreadId: target,
        sourcePoint: { type: "latest_stable" },
        createdBy: "user",
        creationSource: "web",
      }),
  }),

  rollback: (
    threadId: ThreadId,
    targetOrdinal: number,
    options: { readonly restoreFiles?: boolean } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `checkpoint.rollback (ordinal ${targetOrdinal})`,
    threadId,
    build: Effect.fn("Story.Thread.rollback")(function* (ctx, tid) {
      const { checkpoints } = yield* projectionOf(ctx.orchestrator, tid);
      const checkpoint = yield* orFail(
        checkpoints.find((candidate) => candidate.ordinalWithinScope === targetOrdinal),
        `Thread.rollback: no checkpoint at ordinal ${targetOrdinal} on ${tid} (have [${checkpoints.map((c) => c.ordinalWithinScope).join(", ")}])`,
      );
      return {
        type: "checkpoint.rollback" as const,
        commandId: ctx.nextCommandId("rollback"),
        threadId: tid,
        scopeId: checkpoint.scopeId,
        checkpointId: checkpoint.id,
        ...(options.restoreFiles === undefined ? {} : { restoreFiles: options.restoreFiles }),
      };
    }),
  }),

  updateMetadata: (
    threadId: ThreadId,
    fields: {
      readonly title?: string;
      readonly branch?: string | null;
      readonly worktreePath?: string | null;
      readonly expectedWorktreePath?: string | null;
      readonly expectedEmpty?: boolean;
      readonly continuation?: "resume";
    },
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.metadata.update",
    threadId,
    build: Effect.fn("Story.Thread.updateMetadata")(function* (ctx, tid) {
      const { continuation, ...rest } = fields;
      const input =
        continuation === undefined
          ? undefined
          : {
              resumeRunId: yield* orFail(
                activeRunId(yield* projectionOf(ctx.orchestrator, tid)),
                "thread.metadata.update: no run to continue",
              ),
            };
      return {
        type: "thread.metadata.update",
        commandId: ctx.nextCommandId("metadata"),
        threadId: tid,
        ...rest,
        ...(input === undefined
          ? {}
          : { continuation: { messageId: ctx.nextMessageId("continuation"), ...input } }),
      };
    }),
  }),
};

function delegatedTaskCommand(
  action: "acknowledge" | "dispose" | "completeRemote" | "wake-policy",
  parentThreadId: ThreadId,
  child: ThreadId | number,
  build: (
    ctx: CommandContext,
    projection: OrchestrationV2ThreadProjection,
    taskId: OrchestrationV2ThreadProjection["subagents"][number]["id"],
  ) => Built,
): CommandBuilder {
  const builder = `Thread.${action}Delegated`;
  const label = `delegated_task.${action} (${String(child)})`;
  const withTask = (ctx: CommandContext, tid: ThreadId, childRef: ThreadId | number) =>
    projectionOf(ctx.orchestrator, tid).pipe(
      Effect.flatMap((projection) =>
        delegatedTask(projection, childRef, builder).pipe(
          Effect.flatMap((task) => build(ctx, projection, task.id)),
        ),
      ),
    );
  return typeof child === "number"
    ? {
        _tag: "CommandBuilder",
        label,
        threadId: parentThreadId,
        build: (ctx, tid) => withTask(ctx, tid, child),
      }
    : {
        _tag: "CommandBuilder",
        label,
        threadId: parentThreadId,
        peerId: child,
        build: (ctx, tid, childThreadId) => withTask(ctx, tid, childThreadId),
      };
}
