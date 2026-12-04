import { isChatThread, type RunId } from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";

import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import type { ChatMessage } from "../../types";

interface ChatAssistantMetaState {
  readonly showMeta: boolean;
  readonly showCopy: boolean;
  readonly copyStreaming: boolean;
  readonly showFork: boolean;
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
  readonly showActiveTurnDispatchChrome: boolean;
  readonly showDraftPermissions: boolean;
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
  showActiveTurnDispatchChrome: true,
  showDraftPermissions: true,
  detailsCardPopoverOnly: false,
  effectiveVisibility: (v) => v ?? "showAll",
  assistantMeta: ({ isAssistant, isTerminal, streaming, responseInProgress }) => {
    const showMeta = isAssistant && isTerminal && !responseInProgress;
    return {
      showMeta,
      showCopy: showMeta,
      copyStreaming: streaming || responseInProgress,
      showFork: showMeta,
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
  showActiveTurnDispatchChrome: false,
  showDraftPermissions: false,
  detailsCardPopoverOnly: true,
  effectiveVisibility: () => "showAll",
  assistantMeta: ({ isAssistant, streaming }) => {
    const showMeta = isAssistant && !streaming;
    return {
      showMeta,
      showCopy: showMeta,
      copyStreaming: streaming,
      showFork: false,
    };
  },
};

export function resolveChatPresentationPolicy(
  chatPresentation: boolean | undefined,
): ChatPresentationPolicy {
  return chatPresentation === true ? CHAT_POLICY : CLASSIC_POLICY;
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

function isSuppressedChatRow(
  row: MessagesTimelineRow,
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>,
): boolean {
  if (row.kind === "working" || row.kind === "thinking" || row.kind === "context-compaction") {
    return true;
  }
  if (row.kind === "event") {
    const { item, visibility } = row.projectedItem;
    if (item.type === "run_interrupt_request") return true;
    if (item.type === "run_interrupt_result") {
      return !(
        visibility === "local" &&
        item.runId !== null &&
        retryableWorkspacePreparationRunIds?.has(item.runId) === true
      );
    }
  }
  return false;
}

export function applyChatPresentationRows(
  rows: MessagesTimelineRow[],
  chatPresentation: boolean,
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>,
): MessagesTimelineRow[] {
  if (!chatPresentation) return rows;
  let afterAgent = false;
  return rows.flatMap((row): MessagesTimelineRow[] => {
    if (isSuppressedChatRow(row, retryableWorkspacePreparationRunIds)) return [];
    if (row.kind === "event" || row.kind === "html-render" || row.kind === "mcp-app") {
      afterAgent = false;
    }
    if (row.kind !== "message") return [row];
    const fromAgent = row.message.role === "assistant";
    const follows = fromAgent && afterAgent;
    afterAgent = fromAgent;
    return [follows ? { ...row, followsAgentMessage: true } : row];
  });
}
