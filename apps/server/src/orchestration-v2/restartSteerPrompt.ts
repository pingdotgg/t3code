import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { agentContextMessage, isAgentContextMessage } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly opensThread: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [item]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const promptMessages = [...carriedSteers, providerMessage];
    const parts = promptMessages.map((part) => ({
      message: part,
      createdBy: part.createdBy,
      asContext: isAgentContextMessage(
        part,
        input.session,
        part === providerMessage && input.opensThread,
      ),
      text: withMessageSenderNote(
        part,
        projectComposerContextForProvider({
          text: part.text,
          records: part.context?.records ?? [],
        }),
      ),
    }));
    const promptText = parts
      .filter((part) => !part.asContext)
      .map((part, index, prompt) =>
        part.createdBy === "user" && prompt[index - 1]?.createdBy === "agent"
          ? `User message:\n${part.text}`
          : part.text,
      )
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      agentMessages: parts.flatMap((part) =>
        part.asContext ? [agentContextMessage(part.message, part.text)] : [],
      ),
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
