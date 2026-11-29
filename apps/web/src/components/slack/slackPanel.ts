import type { ScopedThreadRef, SlackConversationRef } from "@t3tools/contracts";

import { useRightPanelStore } from "../../rightPanelStore";

export function openSlackConversationInPanel(
  threadRef: ScopedThreadRef,
  conversation: SlackConversationRef,
): void {
  useRightPanelStore.getState().openSlack(threadRef, conversation);
}

export function openSlackInboxInPanel(threadRef: ScopedThreadRef): void {
  useRightPanelStore.getState().openSlack(threadRef);
}
