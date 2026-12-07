import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const firstLine = (text: string) => text.split(/\r?\n/u, 1)[0]?.trim() ?? "";

/**
 * Tells the thread whose agent sent a run's message that the message never ran, because the
 * provider failed to start every time. A person who typed it sees the run fail in the thread;
 * a delegated task reports to its parent through the task itself.
 */
export const reportUnstartedSend = Effect.fn("StartFailureReport.reportUnstartedSend")(
  function* (input: { readonly threadId: ThreadId; readonly runId: RunId }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"], {
      runIds: [input.runId],
    });
    const run = runs.find((candidate) => candidate.id === input.runId);
    // Failed after its last start, or cancelled by a restart during a retry's wait.
    if (
      run === undefined ||
      (run.status !== "failed" && run.status !== "cancelled") ||
      run.delegatedTaskId !== undefined
    ) {
      return;
    }
    const { messages, turnItems } = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "turnItems"],
      {
        messageIds: [run.userMessageId],
        turnItemRunIds: [run.id],
        turnItemTypes: ["error"],
      },
    );
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    const senderThreadId = message?.senderThreadId;
    if (
      message === undefined ||
      message.createdBy !== "agent" ||
      senderThreadId === undefined ||
      senderThreadId === input.threadId
    ) {
      return;
    }
    const sender = yield* threads.getThreadShell(senderThreadId);
    if (sender === null || sender.deletedAt !== null || sender.archivedAt !== null) return;

    const failure = turnItems
      .filter((item) => item.type === "error")
      .toSorted((a, b) => a.ordinal - b.ordinal)
      .at(-1);
    const reason = failure?.type === "error" ? firstLine(failure.failure.message) : "";
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
    const link = Option.isSome(environment)
      ? formatThreadLink(
          { environmentId: yield* environment.value.getEnvironmentId, threadId: input.threadId },
          thread.title,
        )
      : `T3 thread "${input.threadId}"`;
    const text = `Your message to ${link} did not run: its agent failed to start${reason === "" ? "" : ` (${reason})`}. Send it again if it is still needed.`;

    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:start-failure-report:${input.runId}`),
        threadId: senderThreadId,
        messageId: MessageId.make(`message:start-failure-report:${input.runId}`),
        text,
        notification: {
          source: { kind: "system" },
          outcome: "failed",
          summary: "A message this thread sent did not run",
          detail: text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchTags({
          ThreadManagementProviderInstanceDisabledError: (error) =>
            Effect.logWarning("orchestration-v2.start-failure-report.instance-disabled", {
              senderThreadId,
              runId: input.runId,
              instanceId: error.instanceId,
            }),
          OrchestratorRuntimeModeAboveCeilingError: () =>
            Effect.logWarning("orchestration-v2.start-failure-report.above-ceiling", {
              senderThreadId,
              runId: input.runId,
            }),
        }),
      );
  },
);
