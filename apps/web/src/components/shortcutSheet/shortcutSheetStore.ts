import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { AnyRouter } from "@tanstack/react-router";
import { create } from "zustand";

import { isCommandPaletteMounted, isCommandPalettePopupMounted } from "../../commandPaletteStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { projectScriptIdFromCommand } from "../../projectScripts";
import { isRightPanelOpen } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPagePanelRef } from "../../state/pagePanel";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { threadShortcutContext } from "../Sidebar.logic";
import { isAppModalPage } from "../sidebar/mainAppLocation";
import type { ShortcutSheetInput } from "./shortcutSheet.logic";

interface ChatShortcutSource {
  readonly context: Partial<ShortcutMatchContext>;
  readonly scriptKeybindings: ResolvedKeybindingsConfig;
}

let readChat: (() => ChatShortcutSource) | null = null;

/** The main window's chat, which alone knows its composer and whether a turn is running. */
export function registerChatShortcutSource(read: () => ChatShortcutSource): () => void {
  readChat = read;
  return () => {
    if (readChat === read) readChat = null;
  };
}

function readSheetInput(router: AnyRouter): ShortcutSheetInput {
  const { pathname } = router.state.location;
  const primary = appAtomRegistry.get(primaryServerKeybindingsAtom);
  const modal = isAppModalPage(pathname);
  const chat = modal ? undefined : readChat?.();
  if (chat) {
    const isScript = (binding: ResolvedKeybindingsConfig[number]) =>
      projectScriptIdFromCommand(binding.command) !== null;
    return {
      page: "chat",
      context: chat.context,
      // Scripts first: the chat gives an app shortcut on the same keys precedence.
      keybindings: [
        ...chat.scriptKeybindings.filter(isScript),
        ...primary.filter((binding) => !isScript(binding)),
      ],
    };
  }
  const threadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  return {
    page: modal ? "modal" : "app",
    keybindings: primary,
    context: {
      ...threadShortcutContext(threadRef),
      rightPanelOpen: isRightPanelOpen(threadRef ?? readPagePanelRef(pathname)),
      editableFocus: isEditableFocused(document.activeElement),
      usagePageOpen: pathname === "/usage",
    },
  };
}

interface ShortcutSheetState {
  readonly open: boolean;
  /** Held: shown while the modifier is down, without focus. Pinned: a dialog with a filter. */
  readonly mode: "held" | "pinned";
  /** Read once, when the sheet opens: the dialog moves focus. */
  readonly input: ShortcutSheetInput | null;
}

export const useShortcutSheetStore = create<ShortcutSheetState>(() => ({
  open: false,
  mode: "held",
  input: null,
}));

export function closeShortcutSheet(): void {
  useShortcutSheetStore.setState({ open: false });
}

// Closed popups can stay mounted, so only open ones count.
const MODAL_SELECTOR =
  '[data-slot="dialog-popup"][data-open],[data-slot="media-dialog-popup"][data-open],[data-slot="alert-dialog-popup"][data-open],[data-slot="sheet-popup"][data-open]';

export function holdShortcutSheet(router: AnyRouter): boolean {
  if (
    !isCommandPaletteMounted() ||
    isCommandPalettePopupMounted() ||
    document.querySelector(MODAL_SELECTOR) !== null ||
    document.activeElement?.closest("[data-keybinding-capture]")
  )
    return false;
  useShortcutSheetStore.setState({ open: true, mode: "held", input: readSheetInput(router) });
  return true;
}

/** Waits for the closing palette to give focus back, so the sheet describes the place behind it. */
export function pinShortcutSheet(router: AnyRouter): void {
  if (document.activeElement?.closest("[data-command-palette]")) {
    requestAnimationFrame(() => pinShortcutSheet(router));
    return;
  }
  useShortcutSheetStore.setState({ open: true, mode: "pinned", input: readSheetInput(router) });
}
