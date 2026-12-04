import { isChatThread } from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";

import { resolveChatCanvasModel } from "../../components/chat/canvasStore";
import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import type { ChatMessage } from "../../types";

interface ChatAssistantMetaState {
  readonly showMeta: boolean;
  readonly showCopy: boolean;
  readonly copyStreaming: boolean;
}

export interface ChatPresentationPolicy {
  readonly active: boolean;
  readonly hidesWorkingRow: boolean;
  readonly disableFolds: boolean;
  readonly showUserIntentMarker: boolean;
  readonly showUserProjectedStatus: boolean;
  readonly showSystemAttribution: boolean;
  readonly showUserRevertAction: boolean;
  readonly showUserPromptLinkAction: boolean;
  readonly showAssistantStatusBadge: boolean;
  readonly showAssistantForkAction: boolean;
  readonly showActiveTurnDispatchChrome: boolean;
  readonly showPermissions: boolean;
  readonly detailsCardPopoverOnly: boolean;
  readonly effectiveVisibility: (v: ToolCallVisibility | undefined) => ToolCallVisibility;
  readonly assistantMeta: (input: {
    readonly isAssistant: boolean;
    readonly isTerminal: boolean;
    readonly streaming: boolean;
    readonly responseInProgress: boolean;
  }) => ChatAssistantMetaState;
}

const CLASSIC_POLICY: ChatPresentationPolicy = {
  active: false,
  hidesWorkingRow: false,
  disableFolds: false,
  showUserIntentMarker: true,
  showUserProjectedStatus: true,
  showSystemAttribution: true,
  showUserRevertAction: true,
  showUserPromptLinkAction: true,
  showAssistantStatusBadge: true,
  showAssistantForkAction: true,
  showActiveTurnDispatchChrome: true,
  showPermissions: true,
  detailsCardPopoverOnly: false,
  effectiveVisibility: (v) => v ?? "showAll",
  assistantMeta: ({ isAssistant, isTerminal, streaming, responseInProgress }) => {
    const showMeta = isAssistant && isTerminal && !responseInProgress;
    return {
      showMeta,
      showCopy: showMeta,
      copyStreaming: streaming || responseInProgress,
    };
  },
};

const CHAT_POLICY: ChatPresentationPolicy = {
  active: true,
  hidesWorkingRow: true,
  disableFolds: true,
  showUserIntentMarker: false,
  showUserProjectedStatus: false,
  showSystemAttribution: false,
  showUserRevertAction: false,
  showUserPromptLinkAction: false,
  showAssistantStatusBadge: false,
  showAssistantForkAction: false,
  showActiveTurnDispatchChrome: false,
  showPermissions: false,
  detailsCardPopoverOnly: true,
  effectiveVisibility: () => "showAll",
  assistantMeta: ({ isAssistant, streaming }) => {
    const showMeta = isAssistant && !streaming;
    return {
      showMeta,
      showCopy: showMeta,
      copyStreaming: streaming,
    };
  },
};

export function resolveChatPresentationPolicy(
  chatPresentation: boolean | undefined,
): ChatPresentationPolicy {
  return chatPresentation === true ? CHAT_POLICY : CLASSIC_POLICY;
}

export function resolveChatModeCanvasModel(
  input: Parameters<typeof resolveChatCanvasModel>[0] & {
    readonly detailsCardPopoverOnly?: boolean;
  },
): ReturnType<typeof resolveChatCanvasModel> {
  const { detailsCardPopoverOnly = false, ...upstreamInput } = input;
  const model = resolveChatCanvasModel(
    detailsCardPopoverOnly ? { ...upstreamInput, detailsCardInlineOpen: false } : upstreamInput,
  );
  if (!detailsCardPopoverOnly) return model;
  return {
    ...model,
    detailsCardPlacement: null,
    detailsCardMode: "popover",
  };
}

export function isChatServerThread(input: {
  readonly isServerThread: boolean;
  readonly projectionThread: Parameters<typeof isChatThread>[0];
  readonly shellSource: Parameters<typeof isChatThread>[0];
}): boolean {
  return (
    input.isServerThread &&
    (isChatThread(input.projectionThread) || isChatThread(input.shellSource))
  );
}

export function hideEmptyAssistantBody(
  text: string,
  message: Pick<ChatMessage, "attachments">,
): boolean {
  return text.trim().length === 0 && (message.attachments?.length ?? 0) > 0;
}

function isSuppressedChatRow(row: MessagesTimelineRow): boolean {
  if (row.kind === "working" || row.kind === "thinking" || row.kind === "context-compaction") {
    return true;
  }
  if (row.kind === "event") {
    const { type } = row.projectedItem.item;
    if (type === "run_interrupt_request" || type === "run_interrupt_result") {
      return true;
    }
  }
  return false;
}

export function applyChatPresentationRows(
  rows: MessagesTimelineRow[],
  chatPresentation: boolean,
): MessagesTimelineRow[] {
  if (!chatPresentation) return rows;
  let afterAgent = false;
  return rows.flatMap((row): MessagesTimelineRow[] => {
    if (isSuppressedChatRow(row)) return [];
    if (row.kind !== "message") {
      afterAgent = false;
      return [row];
    }
    const fromAgent = row.message.role === "assistant";
    const follows = fromAgent && afterAgent;
    afterAgent = fromAgent;
    return [follows ? { ...row, followsAgentMessage: true } : row];
  });
}
