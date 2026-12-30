import {
  type ChatAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import { hasClaudeSkillMention } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { attemptModes } from "./RuntimePolicy.ts";
import { isProviderCommand } from "./runOutput.ts";

type PromptPart = Parameters<typeof withMessageSenderNote>[0] &
  Pick<OrchestrationV2ConversationMessage, "text" | "context" | "createdBy">;

const promptPartText = (
  part: PromptPart,
  previousCreatedBy: PromptPart["createdBy"] | undefined,
) => {
  const text = withMessageSenderNote(
    part,
    projectComposerContextForProvider({
      text: part.text,
      records: part.context?.records ?? [],
    }),
  );
  return part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
};

const canJoinPrompt = (message: OrchestrationV2ConversationMessage) =>
  message.delegatedCompletion === undefined &&
  message.notification === undefined &&
  !isSlashCommand(message) &&
  !isProviderCommand(message);

/** Adds the queued steers waiting for `run` to its first prompt, in order, while they fit. */
export const joinWaitingSteers = Effect.fn("ProviderTurnStartService.joinWaitingSteers")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly promptText: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly session: ProviderAdapterSessionRuntime;
    /** The mode this turn starts in. */
    readonly runtimeMode: RuntimeMode;
  }) {
    const { run, session } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const steers: Array<{
      readonly queued: OrchestrationV2Run;
      readonly message: OrchestrationV2ConversationMessage;
    }> = [];
    let { promptText, attachments } = input;
    if (!canJoinPrompt(input.providerMessage)) return { steers, promptText, attachments };
    const { thread, runs } = yield* store.getThreadRecords(run.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const waiting = runs
      .filter((queued) => queued.steerWhenReadyRunId === run.id)
      .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
    if (waiting.length === 0) return { steers, promptText, attachments };
    const messages = yield* store.getMessagesById(
      run.threadId,
      waiting.map((queued) => queued.userMessageId),
    );
    const { attempts } = yield* store.getThreadRecords(run.threadId, ["attempts"], {
      attemptIds: waiting.flatMap((queued) => queued.activeAttemptId ?? []),
    });
    let previous = input.providerMessage;
    for (const queued of waiting) {
      const message = messages.get(queued.userMessageId);
      const allowed = attemptModes(
        thread,
        attempts.find((attempt) => attempt.id === queued.activeAttemptId),
      );
      if (
        message === undefined ||
        !canJoinPrompt(message) ||
        queued.freshContext === true ||
        queued.outputSchema !== undefined ||
        isRuntimeModeAbove(input.runtimeMode, allowed.runtimeMode) ||
        !modelSelectionsEqual(
          (message.followsThreadSelection === true ? thread : queued).modelSelection,
          run.modelSelection,
        ) ||
        // Claude expands one skill per message, so a steer naming one keeps its own turn.
        (session.driver === "claudeAgent" && hasClaudeSkillMention(message.text))
      )
        break;
      const text = promptPartText(
        withMessageReferences(message, session, false),
        previous.createdBy,
      );
      const joined = [promptText, text].filter((part) => part !== "").join("\n\n");
      const files = [...attachments, ...message.attachments];
      if (
        joined.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
        getProviderAttachmentLimitError(files) !== undefined
      )
        break;
      promptText = joined;
      attachments = files;
      previous = message;
      steers.push({ queued, message });
    }
    return { steers, promptText, attachments };
  },
);

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
    /** The mode this turn starts in. */
    readonly runtimeMode: RuntimeMode;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const canCarrySteers =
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
      );
    const { thread, turnItems } = canCarrySteers
      ? yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
          turnItemStatuses: ["pending"],
          turnItemRunIds: [attempt.runId],
        })
      : { thread: undefined, turnItems: [] };
    // One sent into a stricter turn, or left above a lowered thread, stays unread and runs on its
    // own once this run ends.
    const turnRunsAbove = (item: OrchestrationV2TurnItem) => {
      const sentInto = input.attempts.find((candidate) => candidate.rootNodeId === item.nodeId);
      return (
        thread !== undefined &&
        isRuntimeModeAbove(
          input.runtimeMode,
          attemptModes(thread, { requestedModes: sentInto?.startedModes }).runtimeMode,
        )
      );
    };
    const carriedSteers = turnItems
      .flatMap((item) =>
        item.type === "user_message" &&
        item.providerThreadId === attempt.providerThreadId &&
        item.messageId !== providerMessage.id &&
        !turnRunsAbove(item) &&
        !item.textOmitted &&
        !isSlashCommandMessage({ role: "user", text: item.text }) &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
          ? [withMessageReferences(item, input.session, false)]
          : [],
      )
      .toSorted((a, b) => a.ordinal - b.ordinal);
    const promptMessages = [...carriedSteers, providerMessage];
    const promptText = promptMessages
      .map((part, index) => promptPartText(part, promptMessages[index - 1]?.createdBy))
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
