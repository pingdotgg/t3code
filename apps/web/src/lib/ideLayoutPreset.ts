import { AuthTerminalOperateScope, type ScopedThreadRef } from "@t3tools/contracts";

import { useRightPanelStore } from "../rightPanelStore";
import { readEnvironmentScope } from "../state/session";
import { useTerminalUiStateStore } from "../terminalUiStateStore";

export function applyIdeLayout(threadRef: ScopedThreadRef): void {
  const rightPanel = useRightPanelStore.getState();
  rightPanel.setMaximized(threadRef, false);
  rightPanel.open(threadRef, "files");

  if (readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)) {
    useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
  }
}

export function restoreChatLayout(threadRef: ScopedThreadRef): void {
  const rightPanel = useRightPanelStore.getState();
  rightPanel.setMaximized(threadRef, false);
  rightPanel.close(threadRef);
  useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
}
