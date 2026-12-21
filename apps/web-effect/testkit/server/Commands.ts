import {
  CommandId,
  ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { threadProjection } from "@t3tools/client-runtime/testkit/Orchestration";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import { latestUnheldRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { thread } from "../fixtures/ServerData.ts";
import * as Timeline from "../fixtures/Timeline.ts";
import type { ServerContext } from "./Context.ts";
import type { FakeShell } from "./Shell.ts";
import type { FakeThreads } from "./Threads.ts";

/** How the server takes the commands it is sent. */
export interface CommandsOptions {
  /**
   * The server's verdict on each command, before it applies it; accepted unless set. Refuse with
   * `refusal`, as the server's own refusals carry the cause the client reads.
   */
  readonly decide?: (
    command: OrchestrationV2Command,
  ) => Effect.Effect<void, OrchestrationV2DispatchCommandError>;
  /**
   * Whether the socket drops under a command, as a reconnect mid-request does: before the server
   * got it (`"request"`, never applied) or after it applied it (`"reply"`, its answer lost).
   * `attempt` counts the command's sends.
   */
  readonly drops?: (
    command: OrchestrationV2Command,
    attempt: number,
  ) => "request" | "reply" | undefined;
}

/**
 * The server's own error for a command it judged and turned down (`OrchestratorCommandRejectedError`
 * in apps/server, which clients can't import; the contract carries it as the refusal's cause, and
 * the client reads its name to know the command was not applied).
 */
class CommandRejected extends Schema.TaggedError<CommandRejected>()(
  "OrchestratorCommandRejectedError",
  { commandId: CommandId, commandType: Schema.String },
) {}

/** The server's refusal of a command it judged, as the server sends it. */
export const refusal = (command: OrchestrationV2Command, message: string) =>
  new OrchestrationV2DispatchCommandError({
    commandId: command.commandId,
    commandType: command.type,
    message,
    cause: new CommandRejected({ commandId: command.commandId, commandType: command.type }),
  });

const encodeModelSelection = Schema.encodeSync(Schema.toCodecJson(ModelSelection)) as (
  selection: ModelSelection,
) => (typeof OrchestrationV2ThreadShell.Encoded)["modelSelection"];

// apps/server ProjectionStore's isInterruptibleRunForShell and isActivityRunForShell.
const interruptible = (run: OrchestrationV2Run) =>
  run.status === "preparing" || run.status === "starting" || run.status === "running";
const active = (
  run: OrchestrationV2Run,
): run is OrchestrationV2Run & {
  readonly status: "preparing" | "starting" | "running" | "waiting";
} => interruptible(run) || run.status === "waiting";
const newest = <Run extends OrchestrationV2Run>(runs: ReadonlyArray<Run>) =>
  runs.toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;

/** The shell fields ProjectionStore derives from a thread's runs, messages and items. */
const shellRunFields = (projection: OrchestrationV2ThreadProjection) => {
  const latest = latestUnheldRun(projection.runs);
  const activity = newest(projection.runs.filter(active));
  const latestUserMessage = projection.messages
    .filter((message) => message.role === "user")
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )[0];
  return {
    latestRunId: latest?.id ?? null,
    latestRunRequestedAt: latest?.requestedAt ?? null,
    latestRunStartedAt: latest?.startedAt ?? null,
    latestRunCompletedAt: latest?.completedAt ?? null,
    activeRunId: newest(projection.runs.filter(interruptible))?.id ?? null,
    activityRunStatus: activity?.status ?? null,
    status: latest?.status ?? "idle",
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    visibleItemCount: projection.visibleTurnItems.length,
  } satisfies Partial<OrchestrationV2ThreadShell>;
};

/**
 * The commands a server takes, applied as its projection applies them: a message becomes its
 * thread's next run and visible prompt, and the sidebar's commands change the shell. It keeps
 * receipts, so a command sent again is answered as before and not applied twice. A command no
 * story has needed yet is a miss: add it here, as the server applies it, when one does.
 */
export const install = (
  ctx: ServerContext,
  { shell, threads }: { readonly shell: FakeShell; readonly threads: FakeThreads },
  options: CommandsOptions = {},
) => {
  const changeThread = (
    threadId: string,
    change: (current: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell,
  ) => {
    const current = shell.thread(threadId);
    if (current === undefined) ctx.miss(`a command for unknown thread ${threadId}`);
    else shell.updateThread(change(current));
  };

  // apps/server Orchestrator.dispatchMessage: an idle thread starts the message's run at once;
  // a busy one queues it behind the active run.
  const takeMessage = (
    command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
    now: DateTime.Utc,
  ) => {
    const projection = threads.projection(command.threadId);
    if (projection === undefined) {
      ctx.miss(`a message for unknown thread ${command.threadId}`);
      return;
    }
    const queued = projection.runs.some(active);
    const ordinal = projection.runs.length + 1;
    const runId = `${command.threadId}-run-${ordinal}`;
    const itemOrdinal =
      Math.max(-1, ...projection.visibleTurnItems.map((row) => row.item.ordinal)) + 1;
    threads.updateProjection(command.threadId, (current) => ({
      ...current,
      runs: [
        ...current.runs,
        Timeline.run(
          command.threadId,
          runId,
          ordinal,
          queued ? "queued" : "starting",
          command.messageId,
          {
            queuePosition: queued
              ? current.runs.filter((run) => run.status === "queued").length + 1
              : null,
            requestedAt: now,
            startedAt: null,
            completedAt: null,
          },
        ),
      ],
      messages: [
        ...current.messages,
        {
          ...Timeline.userMessage(command.threadId, command.messageId, runId, command.text),
          createdAt: now,
          updatedAt: now,
        },
      ],
      visibleTurnItems: [
        ...current.visibleTurnItems,
        Timeline.item(command.threadId, itemOrdinal, {
          id: `user-${command.messageId}`,
          type: "user_message",
          runId,
          messageId: command.messageId,
          inputIntent: queued ? "queued_turn" : "turn_start",
          text: command.text,
          attachments: command.attachments,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          status: queued ? "pending" : "completed",
          startedAt: queued ? null : now,
          completedAt: queued ? null : now,
          updatedAt: now,
        }),
      ],
    }));
    const taken = threads.projection(command.threadId);
    if (taken !== undefined)
      changeThread(command.threadId, (current) => ({ ...current, ...shellRunFields(taken) }));
  };

  const apply = (command: OrchestrationV2Command) =>
    Effect.map(DateTime.now, (now) => {
      switch (command.type) {
        case "message.dispatch":
          return takeMessage(command, now);
        case "thread.fork": {
          const source = shell.thread(command.sourceThreadId);
          return shell.updateThread(
            thread({
              id: command.targetThreadId,
              projectId: source?.projectId ?? "proj-1",
              title: command.title ?? "Side chat",
            }),
          );
        }
        case "thread.metadata.update":
          if (
            command.regenerateTitle !== undefined ||
            command.continuation !== undefined ||
            command.linkedPullRequest !== undefined ||
            command.limitRecovery !== undefined
          )
            break;
          return changeThread(command.threadId, (current) => ({
            ...current,
            ...(command.title === undefined ? {} : { title: command.title }),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            updatedAt: now,
          }));
        case "thread.settle":
          return changeThread(command.threadId, (current) => ({
            ...current,
            settledOverride: "settled",
            settledAt: command.settledAt ?? now,
            pinnedAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: now,
          }));
        case "thread.unsettle":
          return changeThread(command.threadId, (current) => ({
            ...current,
            settledOverride: "active",
            settledAt: null,
            unsettledAt: now,
            updatedAt: now,
          }));
        case "thread.visit":
          return changeThread(command.threadId, (current) => ({
            ...current,
            lastVisitedAt: DateTime.makeUnsafe(command.visitedAt),
          }));
        case "thread.runtime-mode.set":
          return changeThread(command.threadId, (current) => ({
            ...current,
            runtimeMode: command.runtimeMode,
            updatedAt: now,
          }));
        case "thread.interaction-mode.set":
          return changeThread(command.threadId, (current) => ({
            ...current,
            interactionMode: command.interactionMode,
            updatedAt: now,
          }));
        case "thread.delete":
          return shell.removeThread(command.threadId);
      }
      ctx.miss(`the command ${command.type}, which the fake server does not apply yet`);
    });

  let sequence = 1;
  const receipts = new Map<string, number>();
  const attempts = new Map<string, number>();
  const log = answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) => {
    const attempt = (attempts.get(command.commandId) ?? 0) + 1;
    attempts.set(command.commandId, attempt);
    const dropped = options.drops?.(command, attempt);
    const drop = Effect.sync(() => ctx.host.dropSockets()).pipe(Effect.andThen(Effect.never));
    if (dropped === "request") {
      // The socket died before the server read it, so the server never had it.
      log.splice(log.lastIndexOf(command), 1);
      return drop;
    }
    const answered = (at: number) =>
      dropped === "reply" ? drop : Effect.succeed({ sequence: at });
    const receipt = receipts.get(command.commandId);
    if (receipt !== undefined) return answered(receipt);
    return (options.decide?.(command) ?? Effect.void).pipe(
      Effect.andThen(apply(command)),
      Effect.flatMap(() => {
        sequence += 1;
        receipts.set(command.commandId, sequence);
        return answered(sequence);
      }),
    );
  });

  let launchCount = 1;
  // A launched thread joins the shell, as the server's projection adds it.
  const launches = answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
    const launched = thread({
      id: input.threadId ?? `thread-launched-${launchCount++}`,
      projectId: input.projectId,
      title: input.title,
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: encodeModelSelection(input.modelSelection),
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
    });
    shell.updateThread(launched);
    return { threadId: launched.id, projection: threadProjection(launched), resumed: false };
  });

  return {
    /** The commands the server got, in order; a dropped request never arrived. */
    log,
    launches,
    /** The messages the app dispatched, in order. */
    messages: () =>
      log.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
  };
};

export type FakeCommands = ReturnType<typeof install>;
