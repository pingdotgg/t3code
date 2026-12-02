import type { KeybindingCommand } from "@t3tools/contracts";
import { isContextMenuOpen } from "../contextMenuFallback";
import { sideChatShortcutOwner } from "./sideChatScope";

export const COMPOSER_FLOATING_LAYER_SELECTOR =
  '[data-composer-drawer-layer="true"],[data-chat-composer-floating-layer="true"]';

const OPEN = ":is([data-open],[data-ending-style])";
const RIGHT_PANEL_SHEET = "[data-right-panel-sheet]" + OPEN;
const CONTEXT_MENU = '[data-context-menu="true"]';
const OPEN_DIALOG = [
  CONTEXT_MENU,
  '[data-slot="sheet-popup"]:not([data-right-panel-sheet])' + OPEN,
  '[data-slot="sidebar"][data-mobile="true"]' + OPEN,
  ':is([data-slot="dialog-popup"],[data-slot="alert-dialog-popup"],[data-slot="command-dialog-popup"])' +
    OPEN,
  '[role="dialog"][aria-modal="true"]:not([data-right-panel-sheet],[data-closed],[hidden])',
].join(",");
const OPEN_DIALOG_OR_PANEL = OPEN_DIALOG + "," + RIGHT_PANEL_SHEET;
const OPEN_POPUP = [
  ':is([data-slot="menu-popup"],[data-slot="menu-sub-content"],[data-slot="select-popup"],[data-slot="popover-popup"],[data-slot="combobox-popup"],[data-slot="autocomplete-popup"])' +
    OPEN,
  '[data-composer-drawer-layer="true"]',
].join(",");

export function hasOpenShortcutLayer({
  allowRightPanel = false,
  allowPopups = false,
  composerTarget,
}: {
  allowRightPanel?: boolean;
  allowPopups?: boolean;
  composerTarget?: EventTarget | null | undefined;
} = {}): boolean {
  if (isContextMenuOpen()) return true;
  if (document.querySelector(allowRightPanel ? OPEN_DIALOG : OPEN_DIALOG_OR_PANEL)) return true;
  if (allowPopups) return false;
  if (composerTarget === undefined) return document.querySelector(OPEN_POPUP) !== null;
  const owner = sideChatShortcutOwner(composerTarget);
  return Array.from(document.querySelectorAll(OPEN_POPUP)).some(
    (popup) =>
      !popup.matches(COMPOSER_FLOATING_LAYER_SELECTOR) || sideChatShortcutOwner(popup) !== owner,
  );
}

export function isRightPanelShortcut(command: KeybindingCommand | null) {
  return (
    command === "rightPanel.close" ||
    command === "rightPanel.toggle" ||
    command === "rightPanel.toggleMaximized"
  );
}
