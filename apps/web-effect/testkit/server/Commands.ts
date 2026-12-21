import {
  ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { threadProjection } from "@t3tools/client-runtime/testkit/Orchestration";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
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
 * The server's refusal of a command it judged, with its domain error as the cause a real server
 * sends, which tells the client the command was not applied.
 */
export const refusal = (command: OrchestrationV2Command, message: string) =>
  new OrchestrationV2DispatchCommandError({
    commandId: command.commandId,
    commandType: command.type,
    message,
    cause: Object.assign(new Error(message), { name: "OrchestratorCommandRejectedError" }),
  });

const encodeModelSelection = Schema.encodeSync(Schema.toCodecJson(ModelSelection)) as (
  selection: ModelSelection,
) => (typeof OrchestrationV2ThreadShell.Encoded)["modelSelection"];

/**
 * The commands a server takes, applied as its projection applies them: a message becomes its
 * thread's next run, and the sidebar's commands change the shell. It keeps receipts, so a command
 * sent again is answered as before and not applied twice.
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
    if (current !== undefined && current.archivedAt === null) shell.updateThread(change(current));
  };

  // What the server's projection does with each command it takes; others change nothing here.
  const apply = (command: OrchestrationV2Command) =>
    Effect.map(DateTime.now, (now) => {
      switch (command.type) {
        case "message.dispatch":
          return threads.updateProjection(command.threadId, (projection) => {
            const ordinal = projection.runs.length + 1;
            const runId = `${command.threadId}-run-${ordinal}`;
            return {
              ...projection,
              runs: [
                ...projection.runs,
                Timeline.run(command.threadId, runId, ordinal, "running", command.messageId, {
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                }),
              ],
              messages: [
                ...projection.messages,
                Timeline.userMessage(command.threadId, command.messageId, runId, command.text),
              ],
            };
          });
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
        case "thread.snooze":
          return changeThread(command.threadId, (current) => ({
            ...current,
            snoozedUntil: DateTime.makeUnsafe(command.snoozedUntil),
            snoozedAt: now,
            updatedAt: now,
          }));
        case "thread.unsnooze":
          return changeThread(command.threadId, (current) => ({
            ...current,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: now,
          }));
        case "thread.pin":
          return changeThread(command.threadId, (current) => ({
            ...current,
            pinnedAt: current.pinnedAt ?? now,
            ...(command.orderKey === undefined ? {} : { pinOrderKey: command.orderKey }),
            settledOverride:
              current.settledOverride === "settled" ? "active" : current.settledOverride,
            settledAt: current.settledOverride === "settled" ? null : current.settledAt,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: now,
          }));
        case "thread.unpin":
          return changeThread(command.threadId, (current) => ({
            ...current,
            pinnedAt: null,
            pinOrderKey: null,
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
        case "thread.archive":
          return shell.archiveThread(command.threadId, now);
        case "thread.unarchive":
          return shell.unarchiveThread(command.threadId);
        case "thread.delete":
          return shell.removeThread(command.threadId);
        default:
          return undefined;
      }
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
