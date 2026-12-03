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
  effectiveVisibility: () => "showAll",
  assistantMeta: ({ isAssistant, streaming, responseInProgress }) => {
    const showMeta = isAssistant && !streaming;
    return {
      showMeta,
      showCopy: showMeta,
      copyStreaming: streaming,
      showFork: showMeta && !responseInProgress,
    };
  },
};

export function resolveChatPresentationPolicy(
  chatPresentation: boolean | undefined,
): ChatPresentationPolicy {
  return chatPresentation === true ? CHAT_POLICY : CLASSIC_POLICY;
}

export function hideEmptyAssistantBody(
  text: string,
  message: Pick<ChatMessage, "attachments">,
): boolean {
  return text.trim().length === 0 && (message.attachments?.length ?? 0) > 0;
}

export function applyChatPresentationRows(
  rows: MessagesTimelineRow[],
  chatPresentation: boolean,
): MessagesTimelineRow[] {
  if (!chatPresentation) return rows;
  let afterAgent = false;
  return rows.flatMap((row): MessagesTimelineRow[] => {
    if (row.kind === "working" || row.kind === "thinking") return [];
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
