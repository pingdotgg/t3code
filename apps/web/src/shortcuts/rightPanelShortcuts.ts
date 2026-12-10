import type { KeybindingCommand } from "@t3tools/contracts";

import { isContextMenuOpen } from "../contextMenuFallback";

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (
    (command === "rightPanel.close" ||
      command === "rightPanel.toggle" ||
      command === "layout.ide" ||
      command === "layout.chat") &&
    isContextMenuOpen()
  );
}
