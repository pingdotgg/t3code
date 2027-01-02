import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { AnyRouter } from "@tanstack/react-router";
import { flushSync } from "react-dom";
import { create } from "zustand";

import { isCommandPaletteMounted, isCommandPalettePopupMounted } from "../../commandPaletteStore";
import { resolveShortcutCommand, type ShortcutMatchContext } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { projectScriptIdFromCommand } from "../../projectScripts";
import {
  isRightPanelOpen,
  selectActiveRightPanel,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPagePanelRef } from "../../state/pagePanel";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { threadShortcutContext } from "../Sidebar.logic";
import { isAppModalPage } from "../sidebar/mainAppLocation";
import { buildShortcutSheet, type ShortcutSheetInput } from "./shortcutSheet.logic";

interface ChatShortcutSource {
  readonly context: Partial<ShortcutMatchContext>;
  readonly scriptKeybindings: ResolvedKeybindingsConfig;
  readonly handles: (command: KeybindingCommand) => boolean;
}

/** The chats in the main window. Each alone knows its composer and whether a turn is running. */
const chats = new Map<() => ChatShortcutSource, (() => boolean) | null>();

/** `ownsFocus` tells whether a side chat or a popup it opened has focus. Null for the page's chat. */
export function registerChatShortcutSource(
  ownsFocus: (() => boolean) | null,
  read: () => ChatShortcutSource,
): () => void {
  chats.set(read, ownsFocus);
  return () => {
    chats.delete(read);
  };
}

function focusedChat() {
  const entries = [...chats];
  const side = entries.find(([, ownsFocus]) => ownsFocus?.());
  const [read] = side ?? entries.findLast(([, ownsFocus]) => ownsFocus === null) ?? [];
  return read ? { ...read(), page: side ? ("sideChat" as const) : ("chat" as const) } : null;
}

/**
 * The app's bindings in their order, with the scripts of the chat's own machine. A remote
 * machine's scripts go first, since an app shortcut on the same keys wins over them.
 */
function withChatScripts(
  primary: ResolvedKeybindingsConfig,
  chatKeybindings: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  const isScript = (binding: ResolvedKeybindingsConfig[number]) =>
    projectScriptIdFromCommand(binding.command) !== null;
  const scripts = new Map(
    chatKeybindings.filter(isScript).map((binding) => [JSON.stringify(binding), binding]),
  );
  const kept = primary.filter(
    (binding) => !isScript(binding) || scripts.delete(JSON.stringify(binding)),
  );
  return [...scripts.values(), ...kept];
}

let pageHandles: ((command: KeybindingCommand) => boolean) | null = null;

/** For a page without a chat that runs some of a chat's commands itself, such as Issues. */
export function registerPageShortcuts(handles: (command: KeybindingCommand) => boolean) {
  pageHandles = handles;
  return () => {
    if (pageHandles === handles) pageHandles = null;
  };
}

// Asked once, when the sheet opens: the answer comes from effect events, which cannot run in a render.
const handledCommands = (
  keybindings: ResolvedKeybindingsConfig,
  handles: (command: KeybindingCommand) => boolean,
) => new Set(keybindings.map((binding) => binding.command).filter(handles));

const isPullRequestOpen = (threadRef: ReturnType<typeof resolveThreadRouteRef>) =>
  selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) === "pull-request";

function readSheetInput(router: AnyRouter): ShortcutSheetInput {
  const { pathname } = router.state.location;
  const primary = appAtomRegistry.get(primaryServerKeybindingsAtom);
  const modal = isAppModalPage(pathname);
  const threadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  const chat = modal ? null : focusedChat();
  if (chat) {
    const keybindings = withChatScripts(primary, chat.scriptKeybindings);
    return {
      page: chat.page,
      context: chat.context,
      // The panel with the pull request handles this one, not the chat.
      handled: handledCommands(keybindings, (command) =>
        command === "pullRequest.copyNumber" ? isPullRequestOpen(threadRef) : chat.handles(command),
      ),
      keybindings,
    };
  }
  const rightPanelOpen = isRightPanelOpen(threadRef ?? readPagePanelRef(pathname));
  return {
    page: modal ? "modal" : "app",
    keybindings: primary,
    handled: handledCommands(primary, (command) => !modal && pageHandles?.(command) === true),
    context: {
      ...threadShortcutContext(threadRef),
      rightPanelOpen,
      editableFocus: isEditableFocused(document.activeElement),
      usagePageOpen: pathname === "/usage",
    },
  };
}

interface ShortcutSheetState {
  readonly open: boolean;
  /** Held: the modifier is still down and focus stays behind the sheet. Kept: it was let go. */
  readonly mode: "held" | "kept" | "pinned";
  /** Read once, when the sheet opens: the dialog moves focus. */
  readonly input: ShortcutSheetInput | null;
  /** What had focus when the sheet opened. */
  readonly opener: Element | null;
}

export const useShortcutSheetStore = create<ShortcutSheetState>(() => ({
  open: false,
  mode: "held",
  input: null,
  opener: null,
}));

export function closeShortcutSheet(): void {
  useShortcutSheetStore.setState({ open: false });
}

// Closed popups can stay mounted, so only open ones count. Settings and Usage are pages.
const MODAL_SELECTOR =
  ':is([data-slot="dialog-popup"],[data-slot="media-dialog-popup"],[data-slot="alert-dialog-popup"],[data-slot="sheet-popup"])[data-open]:not([data-app-modal])';

/** Moves focus to the search field, now that letting go ended the hold. */
export function keepShortcutSheet(): void {
  useShortcutSheetStore.setState({ mode: "kept" });
}

export function holdShortcutSheet(router: AnyRouter): boolean {
  if (
    !isCommandPaletteMounted() ||
    isCommandPalettePopupMounted() ||
    document.querySelector(MODAL_SELECTOR) !== null ||
    document.activeElement?.closest("[data-keybinding-capture]")
  )
    return false;
  useShortcutSheetStore.setState({
    open: true,
    mode: "held",
    input: readSheetInput(router),
    opener: document.activeElement,
  });
  return true;
}

/** Waits for the closing palette to give focus back, so the sheet describes the place behind it. */
export function pinShortcutSheet(router: AnyRouter): void {
  if (document.activeElement?.closest("[data-command-palette]")) {
    requestAnimationFrame(() => pinShortcutSheet(router));
    return;
  }
  useShortcutSheetStore.setState({
    open: true,
    mode: "pinned",
    input: readSheetInput(router),
    opener: document.activeElement,
  });
}

/** Select all, copy, paste, cut, undo and redo belong to the search field. */
const isTextEditingKey = ({ key, altKey, shiftKey }: KeyboardEvent) =>
  !altKey && (shiftKey ? /^z$/i : /^[acvxz]$/i).test(key);

/**
 * Runs a listed shortcut pressed in the search field: closes the sheet, gives focus back, and
 * presses the key again there. Most shortcuts depend on focus, or do nothing behind a dialog.
 */
export function runShortcutFromSheet(event: KeyboardEvent): boolean {
  const { open, input, opener } = useShortcutSheetStore.getState();
  if (!open || !input) return false;
  // Mid-composition the key belongs to the input method.
  if (event.isComposing || event.keyCode === 229) return false;
  // A key without a modifier is text for the search field, and Escape closes the sheet.
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d+$/.test(event.key)) return false;
  if (isTextEditingKey(event)) return false;
  const command = resolveShortcutCommand(event, input.keybindings, { context: input.context });
  const works = buildShortcutSheet(input).here.some(
    (row) =>
      row.command === command ||
      (row.jumpRange && command?.startsWith(row.command.replace(/\d$/, ""))),
  );
  if (!works) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  // "held" removes the dialog without its closing animation, which would still block shortcuts.
  flushSync(() => useShortcutSheetStore.setState({ open: false, mode: "held" }));
  if (opener instanceof HTMLElement) opener.focus();
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", event));
  return true;
}
