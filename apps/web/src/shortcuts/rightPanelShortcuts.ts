import { RIGHT_PANEL_JUMP_KEYBINDING_COMMANDS, type KeybindingCommand } from "@t3tools/contracts";

import { isContextMenuOpen } from "../contextMenuFallback";
import { isRightPanelTabSwitchCommand, rightPanelJumpIndexFromCommand } from "../keybindings";

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (
    (command === "rightPanel.close" ||
      command === "rightPanel.toggle" ||
      isRightPanelTabSwitchCommand(command)) &&
    isContextMenuOpen()
  );
}

export function focusRightPanelShell() {
  // Hold panel focus synchronously so hiding or unmounting the previous tab keeps previewFocus.
  document
    .querySelector<HTMLElement>("[data-preview-panel-mode]:not([inert])")
    ?.focus({ preventScroll: true });
}

export function resolveRightPanelTabTarget<TSurface extends { readonly id: string }>(
  surfaces: readonly TSurface[],
  activeSurfaceId: string | null,
  command: KeybindingCommand,
): TSurface | null {
  if (surfaces.length === 0) return null;
  if (command === "rightPanel.previous" || command === "rightPanel.next") {
    if (surfaces.length < 2) return null;
    const currentIndex = surfaces.findIndex((surface) => surface.id === activeSurfaceId);
    const offset = command === "rightPanel.next" ? 1 : -1;
    const nextIndex =
      currentIndex === -1
        ? command === "rightPanel.next"
          ? 0
          : surfaces.length - 1
        : (currentIndex + offset + surfaces.length) % surfaces.length;
    return surfaces[nextIndex] ?? null;
  }
  const jumpIndex = rightPanelJumpIndexFromCommand(command);
  if (jumpIndex === null) return null;
  // Matches Chrome, Safari, and Firefox: 1-8 pick that tab, 9 jumps to the last tab.
  const targetIndex =
    jumpIndex === RIGHT_PANEL_JUMP_KEYBINDING_COMMANDS.length - 1 ? surfaces.length - 1 : jumpIndex;
  const target = surfaces[targetIndex] ?? null;
  return target && target.id !== activeSurfaceId ? target : null;
}
