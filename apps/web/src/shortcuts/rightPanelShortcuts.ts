import type { KeybindingCommand } from "@t3tools/contracts";

import { isContextMenuOpen } from "../contextMenuFallback";
import { isElementOfAnyWindow } from "../lib/ownerWindow";

export function rightPanelTabShortcutContext(target: EventTarget | null) {
  const rightPanelTabFocus =
    isElementOfAnyWindow(target) && target.closest("[data-right-panel-tab-button]") !== null;
  return {
    rightPanelTabFocus,
    rightPanelRecentFocus:
      rightPanelTabFocus ||
      (isElementOfAnyWindow(target) && target.closest("[data-side-chat-pane]") !== null),
  };
}

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (command === "rightPanel.close" || command === "rightPanel.toggle") && isContextMenuOpen();
}
