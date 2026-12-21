import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

type PromptTextPart = {
  readonly text: string;
  readonly context?: OrchestrationV2ConversationMessage["context"];
  readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
  readonly creationSource: OrchestrationV2ConversationMessage["creationSource"];
  readonly scheduledTaskId?: OrchestrationV2ConversationMessage["scheduledTaskId"];
  readonly senderThreadId?: OrchestrationV2ConversationMessage["senderThreadId"];
  readonly linkedSender?: OrchestrationV2ConversationMessage["linkedSender"];
};

export function isInitialSteerCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): boolean {
  return isSlashCommand(message) || isProviderCommand(message);
}

export function renderPromptMessagePart(
  part: PromptTextPart,
  previousCreatedBy?: OrchestrationV2ConversationMessage["createdBy"],
): string {
  const text = withMessageSenderNote(
    part,
    projectComposerContextForProvider({
      text: part.text,
      records: part.context?.records ?? [],
    }),
  );
  return text.length > 0 && part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
}

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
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
                ? [withMessageReferences(item, input.session, false)]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const initialSteerItems =
      attempt.reason === "initial" && !input.manualResume && !isInitialSteerCommand(providerMessage)
        ? (input.turnItems ?? [])
            .flatMap((item) =>
              item.type === "user_message" &&
              item.runId === attempt.runId &&
              item.nodeId === attempt.rootNodeId &&
              item.providerThreadId === attempt.providerThreadId &&
              item.providerTurnId === null &&
              item.status === "pending" &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isInitialSteerCommand(item) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [item]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const initialSteers = initialSteerItems.map((item) =>
      withMessageReferences(item, input.session, false),
    );
    const promptMessages = [...carriedSteers, providerMessage, ...initialSteers];
    const promptText = promptMessages
      .map((part, index) => renderPromptMessagePart(part, promptMessages[index - 1]?.createdBy))
      .filter((part) => part.length > 0)
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
      initialSteerItems,
    };
  },
);
