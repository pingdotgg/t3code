import {
  CommandId,
  type OrchestrationV2DomainEvent,
  RunId,
  type ThreadId,
  ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  OrchestrationDispatchCommandError,
  WS_METHODS,
} from "@t3tools/contracts";
import { threadProjection } from "@t3tools/client-runtime/testkit/Orchestration";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import { decideGuestMessageSend, decideGuestShareCommand } from "@t3tools/shared/guestShareDecider";
import {
  queuedRunCancellationEvents,
  queuedRunEditEvents,
  queuedRunReorderEvents,
  queuedRunsInDeliveryOrder,
  queueReleaseEvents,
} from "@t3tools/shared/orchestrationV2QueuedRuns";
import {
  isActivityRunForShell,
  isInterruptibleRunForShell,
} from "@t3tools/shared/orchestrationV2ThreadShell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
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

const isRefusal = Schema.is(OrchestrationV2DispatchCommandError);

type ThreadRecordEvent = Extract<
  OrchestrationV2DomainEvent,
  { readonly payload: OrchestrationV2ThreadProjection["thread"] }
>["type"];

const encodeModelSelection = Schema.encodeSync(Schema.toCodecJson(ModelSelection)) as (
  selection: ModelSelection,
) => (typeof OrchestrationV2ThreadShell.Encoded)["modelSelection"];

/**
 * Commands applied to each thread's projection as the server applies them; rows follow through the
 * server's shared derivation. Receipts answer a resent command without applying it twice. A
 * command no story has needed yet is a miss: add it, as the server applies it, when one does.
 */
export const install = (
  ctx: ServerContext,
  { shell, threads }: { readonly shell: FakeShell; readonly threads: FakeThreads },
  options: CommandsOptions = {},
) => {
  // apps/server Orchestrator: a thread command emits the thread's new record under its event type.
  const changeThread = (
    command: { readonly type: string; readonly threadId: ThreadId },
    type: ThreadRecordEvent,
    now: DateTime.Utc,
    change: (
      current: OrchestrationV2ThreadProjection["thread"],
    ) => OrchestrationV2ThreadProjection["thread"],
  ) => {
    const current = threads.projection(command.threadId);
    if (current === undefined)
      return ctx.miss(`${command.type} for unknown thread ${command.threadId}`);
    const payload = change(current.thread);
    threads.emit(command.threadId, [
      {
        type,
        threadId: command.threadId,
        providerInstanceId: payload.providerInstanceId,
        occurredAt: now,
        payload,
      },
    ]);
  };

  // apps/server ThreadWorkspaceService.move: a thread joins another project, or its project's
  // missing folder is repointed; either way the thread's own path resets.
  const workspaceMoves = answer(ctx.host, WS_METHODS.threadsMoveWorkspace, ({ threadId, target }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const current = threads.projection(threadId)?.thread;
      const projectId = target.type === "project" ? target.projectId : current?.projectId;
      const project = shell.current().projects.find((candidate) => candidate.id === projectId);
      if (current === undefined || project === undefined || projectId === undefined) {
        const message = `a workspace move the server cannot make: ${threadId} to ${target.type}`;
        ctx.miss(message);
        return yield* new OrchestrationDispatchCommandError({ message });
      }
      if (target.type === "project-directory") {
        shell.setProject({
          ...project,
          workspaceRoot: target.path,
          updatedAt: DateTime.formatIso(now),
        });
      }
      changeThread(
        { type: "thread.workspace.move", threadId },
        "thread.metadata-updated",
        now,
        (thread) => ({
          ...thread,
          projectId,
          worktreePath: null,
          branch: null,
          updatedAt: now,
        }),
      );
      return {
        projectId,
        cwd: target.type === "project-directory" ? target.path : project.workspaceRoot,
      };
    }),
  );

  // apps/server's queued start, which its worker runs once nothing is active: the next run in
  // delivery order starts, and its prompt's pending item joins the turn in place.
  const startNextQueuedRun = (threadId: ThreadId, now: DateTime.Utc) => {
    const projection = threads.projection(threadId);
    if (projection === undefined || projection.runs.some(isActivityRunForShell)) return;
    const run = queuedRunsInDeliveryOrder(projection)[0];
    const message = projection.messages.find((candidate) => candidate.id === run?.userMessageId);
    if (run === undefined || message === undefined) return;
    const pending = projection.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === message.id,
    );
    const prompt =
      pending?.type === "user_message"
        ? pending
        : Timeline.item(
            threadId,
            Math.max(-1, ...projection.turnItems.map((other) => other.ordinal)) + 1,
            {
              id: `user-${message.id}`,
              type: "user_message",
              messageId: message.id,
              inputIntent: "queued_turn",
              text: message.text,
              attachments: message.attachments,
              createdBy: message.createdBy,
              creationSource: message.creationSource,
            },
          ).item;
    if (prompt.type !== "user_message") return;
    const base = { threadId, runId: run.id, providerInstanceId: run.providerInstanceId };
    threads.emit(threadId, [
      {
        ...base,
        occurredAt: now,
        type: "run.updated",
        payload: { ...run, status: "starting", queuePosition: null, startedAt: null },
      },
      {
        ...base,
        occurredAt: now,
        type: "turn-item.updated",
        payload: {
          ...prompt,
          runId: run.id,
          inputIntent: "queued_turn",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ]);
  };

  // apps/server Orchestrator.dispatchMessage: an idle thread starts the message's run at once;
  // a busy one queues it behind the active run, its prompt pending.
  const takeMessage = (
    command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
    now: DateTime.Utc,
  ) => {
    const projection = threads.projection(command.threadId);
    if (projection === undefined) {
      ctx.miss(`a message for unknown thread ${command.threadId}`);
      return;
    }
    // A guest's message goes as the owner sent it, and its share records it sent.
    const guestSend =
      command.guestMessageId === undefined
        ? undefined
        : decideGuestMessageSend({
            thread: projection.thread,
            guestMessageId: command.guestMessageId,
            now,
          });
    if (guestSend !== undefined && Result.isFailure(guestSend)) {
      ctx.miss(`a guest send the server refuses: ${guestSend.failure}`);
      return;
    }
    if (guestSend !== undefined) {
      threads.emit(command.threadId, [
        {
          type: "thread.guest-share-updated",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: guestSend.success.thread,
        },
      ]);
    }
    const text = guestSend === undefined ? command.text : guestSend.success.text;
    const queued = projection.runs.some(isActivityRunForShell);
    const ordinal = projection.runs.length + 1;
    const runId = RunId.make(`${command.threadId}-run-${ordinal}`);
    const itemOrdinal = Math.max(-1, ...projection.turnItems.map((item) => item.ordinal)) + 1;
    const run = Timeline.run(
      command.threadId,
      runId,
      ordinal,
      queued ? "queued" : "starting",
      command.messageId,
      {
        queuePosition: queued
          ? projection.runs.filter((other) => other.status === "queued").length + 1
          : null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
      },
    );
    const message = {
      ...Timeline.userMessage(command.threadId, command.messageId, runId, text),
      ...(guestSend === undefined
        ? {}
        : { context: { version: 1 as const, records: [], guest: guestSend.success.guest } }),
      attachments: command.attachments,
      createdAt: now,
      updatedAt: now,
    };
    const { item } = Timeline.item(command.threadId, itemOrdinal, {
      id: `user-${command.messageId}`,
      type: "user_message",
      runId,
      messageId: command.messageId,
      inputIntent: queued ? "queued_turn" : "turn_start",
      text,
      attachments: command.attachments,
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      status: queued ? "pending" : "completed",
      startedAt: queued ? null : now,
      completedAt: queued ? null : now,
      updatedAt: now,
    });
    const base = {
      threadId: command.threadId,
      runId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
    };
    threads.emit(command.threadId, [
      { ...base, type: "run.created", payload: run },
      { ...base, type: "message.updated", payload: message },
      { ...base, type: "turn-item.updated", payload: item },
    ]);
  };

  const apply = (command: OrchestrationV2Command) =>
    Effect.map(DateTime.now, (now) => {
      switch (command.type) {
        case "message.dispatch":
          return takeMessage(command, now);
        case "thread.fork": {
          const source = shell.thread(command.sourceThreadId);
          return shell.setRow(
            thread({
              id: command.targetThreadId,
              projectId: source?.projectId ?? "proj-1",
              title: command.title ?? "Side chat",
              lineage: {
                rootThreadId: source?.lineage.rootThreadId ?? command.sourceThreadId,
                parentThreadId: command.sourceThreadId,
                relationshipToParent: "fork",
                ...(command.sideChat === true ? { sideChat: true } : {}),
              },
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
          return changeThread(command, "thread.metadata-updated", now, (current) => ({
            ...current,
            ...(command.title === undefined ? {} : { title: command.title }),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            updatedAt: now,
          }));
        case "thread.settle":
          return changeThread(command, "thread.settled", now, (current) => ({
            ...current,
            settledOverride: "settled",
            settledAt: command.settledAt ?? now,
            pinnedAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: now,
          }));
        case "thread.unsettle":
          return changeThread(command, "thread.unsettled", now, (current) => ({
            ...current,
            settledOverride: "active",
            settledAt: null,
            unsettledAt: now,
            updatedAt: now,
          }));
        case "thread.visit":
          return changeThread(command, "thread.visited", now, (current) => ({
            ...current,
            lastVisitedAt: DateTime.makeUnsafe(command.visitedAt),
          }));
        case "thread.runtime-mode.set":
          return changeThread(command, "thread.runtime-mode-updated", now, (current) => ({
            ...current,
            runtimeMode: command.runtimeMode,
            updatedAt: now,
          }));
        case "thread.interaction-mode.set":
          return changeThread(command, "thread.interaction-mode-updated", now, (current) => ({
            ...current,
            interactionMode: command.interactionMode,
            updatedAt: now,
          }));
        case "queued-run.cancel": {
          // apps/server Orchestrator.dispatchQueuedRunCancel.
          const projection = threads.projection(command.threadId);
          const run = projection?.runs.find((candidate) => candidate.id === command.runId);
          if (projection === undefined || run?.status !== "queued") break;
          return threads.emit(command.threadId, queuedRunCancellationEvents(projection, run, now));
        }
        case "queued-run.reorder": {
          const projection = threads.projection(command.threadId);
          if (projection === undefined) break;
          const reordered = queuedRunReorderEvents(projection, command, now);
          if (Result.isFailure(reordered)) return refusal(command, reordered.failure);
          return threads.emit(command.threadId, reordered.success);
        }
        case "queued-run.edit": {
          const projection = threads.projection(command.threadId);
          const queuedRun = projection?.runs.find((candidate) => candidate.id === command.runId);
          const queuedMessage = projection?.messages.find(
            (candidate) => candidate.id === queuedRun?.userMessageId,
          );
          if (queuedRun?.status !== "queued" || queuedMessage === undefined) break;
          return threads.emit(
            command.threadId,
            queuedRunEditEvents({
              queuedRun,
              updatedRun:
                command.modelSelection === undefined
                  ? queuedRun
                  : {
                      ...queuedRun,
                      modelSelection: command.modelSelection,
                      providerInstanceId: command.modelSelection.instanceId,
                    },
              queuedMessage,
              queuedTurnItem: projection?.turnItems.find(
                (item) => item.type === "user_message" && item.messageId === queuedMessage.id,
              ),
              edit: {
                text: command.text,
                attachments: command.attachments,
                context: command.context,
                pinsModel: command.modelSelection !== undefined,
              },
              now,
            }),
          );
        }
        case "queue.resume":
        case "queued-run.start": {
          const projection = threads.projection(command.threadId);
          if (projection === undefined) break;
          const selectedRun =
            command.type === "queued-run.start"
              ? projection.runs.find((run) => run.id === command.runId && run.status === "queued")
              : undefined;
          if (command.type === "queued-run.start" && selectedRun === undefined) break;
          threads.emit(
            command.threadId,
            queueReleaseEvents({ threadId: command.threadId, projection, selectedRun, now }),
          );
          return startNextQueuedRun(command.threadId, now);
        }
        case "checkpoint.rollback": {
          // apps/server Orchestrator.dispatchCheckpointRollback: the request is recorded, and the
          // provider's rollback, which this server never runs, would follow it.
          const projection = threads.projection(command.threadId);
          if (projection === undefined) break;
          return threads.emit(command.threadId, [
            {
              type: "thread.metadata-updated",
              threadId: command.threadId,
              providerInstanceId: projection.thread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...projection.thread,
                rollbackRequestId: command.commandId,
                rollbackFailure: null,
                rollbackUnrestored: null,
                updatedAt: now,
              },
            },
            {
              type: "checkpoint.rollback-requested",
              threadId: command.threadId,
              providerInstanceId: projection.thread.modelSelection.instanceId,
              occurredAt: now,
              payload: {
                scopeId: command.scopeId,
                checkpointId: command.checkpointId,
                requestedAt: now,
              },
            },
          ]);
        }
        case "thread.guest-share.close":
        case "thread.guest-message.dismiss": {
          const projection = threads.projection(command.threadId);
          if (projection === undefined) break;
          const decided = decideGuestShareCommand({ thread: projection.thread, command, now });
          if (Result.isFailure(decided)) break;
          return threads.emit(command.threadId, [
            {
              type: "thread.guest-share-updated",
              threadId: command.threadId,
              providerInstanceId: projection.thread.providerInstanceId,
              occurredAt: now,
              payload: decided.success,
            },
          ]);
        }
        case "run.interrupt":
        case "thread.stop": {
          // The server records the Stop on the run; the provider confirms it or the server marks
          // it unresponsive later, which a story emits.
          const projection = threads.projection(command.threadId);
          const run =
            command.type === "run.interrupt"
              ? projection?.runs.find((candidate) => candidate.id === command.runId)
              : projection?.runs.filter(isInterruptibleRunForShell).at(-1);
          if (projection === undefined || run === undefined) break;
          const { item } = Timeline.item(
            command.threadId,
            Math.max(-1, ...projection.turnItems.map((other) => other.ordinal)) + 1,
            {
              id: `interrupt-${command.commandId}`,
              type: "run_interrupt_request",
              runId: run.id,
              status: "running",
              title: "Interrupt",
              message: "Stopped by user",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          );
          return threads.emit(command.threadId, [
            {
              type: "turn-item.updated",
              threadId: command.threadId,
              runId: run.id,
              occurredAt: now,
              payload: item,
            },
          ]);
        }
        case "thread.delete":
          return threads.removeThread(command.threadId);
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
      // A command the server judged and refused fails the dispatch, as the server's does.
      Effect.flatMap((refused) => (isRefusal(refused) ? Effect.fail(refused) : Effect.void)),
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
    shell.setRow(launched);
    return { threadId: launched.id, projection: threadProjection(launched), resumed: false };
  });

  return {
    /** The commands the server got, in order; a dropped request never arrived. */
    log,
    launches,
    /** The thread workspace moves the server made, in order. */
    workspaceMoves,
    /** The messages the app dispatched, in order. */
    messages: () =>
      log.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
  };
};

export type FakeCommands = ReturnType<typeof install>;
