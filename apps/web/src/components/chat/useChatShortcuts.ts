import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import { useEffect, useEffectEvent, useRef } from "react";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import {
  findStepFromShortcut,
  isUseSelectionForFindShortcut,
  resolveChatShortcutCommand,
  resolveShortcutCommand,
  type ShortcutMatchContext,
} from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { eventDocument, isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { registerChatShortcutSource } from "../shortcutSheet/shortcutSheetStore";
import { isTerminalCloseConfirmPending } from "../../lib/terminalCloseConfirm";
import {
  preventRepeatedTerminalCloseShortcut,
  preventTerminalCloseShortcut,
} from "../../lib/terminalCloseShortcut";
import { getTerminalFocusOwner, type TerminalFocusOwner } from "../../lib/terminalFocus";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { isRightPanelShortcutBlockedByContextMenu } from "../../shortcuts/rightPanelShortcuts";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { setThreadFindSelection } from "./threadFindStore";
import { isInsideComposerFloatingLayer } from "./composerEventScope";
import {
  ESCAPE_LAYER_SELECTOR,
  eventPathContainsSelector,
  isComposerBehindModal,
  shouldTypeToFocusComposer,
  threadFindTakesEscape,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "./composerFocusRedirect";
import { COMPOSER_SHORTCUT_COMMANDS, composerShortcutCommands } from "./composerShortcuts";

/** Returning false lets the key through, except for cycling while a terminal owns focus. */
export type ChatShortcutHandler = (context: {
  readonly event: KeyboardEvent;
  readonly terminalFocusOwner: TerminalFocusOwner | null;
}) => boolean | void;

export type ChatShortcutCommands = Partial<Record<KeybindingCommand, ChatShortcutHandler>>;

/** Window-level commands the main chat still runs while focus is in its side chat pane. */
const SIDE_CHAT_PANE_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "rightPanel.toggle",
  "rightPanel.close",
  "rightPanel.toggleMaximized",
]);
/** A side chat's own commands, run from anywhere in its pane. */
const SIDE_CHAT_OWN_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "chat.find",
  "thread.copyReference",
  "thread.toggleRead",
  "thread.steerQueuedMessage",
  "thread.editQueuedMessage",
  "thread.previousTurn",
  "thread.nextTurn",
]);
// The narrow right panel renders as a sheet-popup, so it must not block closing itself.
const OPEN_LAYER = `:is(${TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR}):not([data-slot="sheet-popup"])`;
const OPEN_LAYER_EXCEPT_THREAD_DETAILS = `${OPEN_LAYER}:not([data-slot="popover-popup"][data-workspace-area="details"])`;

// The code editor's search panel sits in a shadow root, so match it on the event path.
const FIND_BAR = '[role="search"], [data-search-panel]';

// The mobile sidebar is a layer of the app, not a popup a chat opened.
const PORTALLED_POPUP = `${OPEN_LAYER}:not([data-slot="sidebar"])`;

// Popups portal out of the side chat pane, so DOM ancestry cannot name their chat;
// the embedded pane that last took focus or a pointer press owns them instead.
const popupOwners = new WeakMap<Document, Element>();
const embeddedPanes = new Set<Element>();

function isInsidePortalledPopup(target: Element): boolean {
  return isInsideComposerFloatingLayer(target) || target.closest(PORTALLED_POPUP) !== null;
}

function trackPopupOwner(target: EventTarget | null) {
  if (!isElementOfAnyWindow(target) || target.hasAttribute("data-base-ui-focus-guard")) return;
  const pane = target.closest("[data-side-chat-pane]");
  if (pane === null && isInsidePortalledPopup(target)) return;
  if (pane && embeddedPanes.has(pane)) popupOwners.set(target.ownerDocument, pane);
  else popupOwners.delete(target.ownerDocument);
}

const onPopupOwnerEvent = (event: Event) => trackPopupOwner(event.target);

/** Whether a key event belongs to a side chat: pressed in its pane or in a popup it opened. */
export function isSideChatShortcutTarget(target: EventTarget | null): boolean {
  return sideChatOwnerFor(target) !== null;
}

/**
 * Whether a side chat's key was pressed in its pane or a composer popup. Its other popups,
 * such as a message menu, keep their keys: neither chat acts on them.
 */
export function isSideChatCommandTarget(target: EventTarget | null): boolean {
  return (
    isElementOfAnyWindow(target) &&
    (target.closest("[data-side-chat-pane]") !== null || isInsideComposerFloatingLayer(target))
  );
}

function sideChatOwnerFor(target: EventTarget | null): Element | null {
  if (!isElementOfAnyWindow(target)) return null;
  const pane = target.closest("[data-side-chat-pane]");
  if (pane) return pane;
  const popupOwner = popupOwners.get(target.ownerDocument);
  return popupOwner?.isConnected &&
    isInsidePortalledPopup(target) &&
    popupOwner.closest("[inert]") === null
    ? popupOwner
    : null;
}

function selectedThreadFindQuery(doc: Document, threadKey: string): string {
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return "";
  // Both ends must be in this chat's timeline, even when the window also shows a side chat.
  const node = selection.getRangeAt(0).commonAncestorContainer;
  const element = isElementOfAnyWindow(node) ? node : node.parentElement;
  const viewport = element?.closest<HTMLElement>("[data-thread-find-key]");
  if (viewport?.dataset.threadFindKey !== threadKey || isEditableFocused(element)) return "";
  return normalizeThreadSearchQuery(selection.toString().replace(/[\r\n]+/g, " "));
}

interface ChatShortcutsInput {
  readonly enabled: boolean;
  /**
   * A side chat inside another chat handles its pane's find and queue, composer chords, and
   * the popups it portals out via a capture listener on `window`, while keeping Escape find
   * dismissal on its pane and leaving non-composer window shortcuts to the outer chat.
   */
  readonly embedded?: boolean;
  readonly composerElement?: HTMLElement | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly scriptKeybindings: ResolvedKeybindingsConfig;
  readonly getShortcutContext: (target: EventTarget | null) => ShortcutMatchContext & {
    readonly modelPickerOpen: boolean;
  };
  readonly threadFindActive: boolean;
  readonly threadFindKey?: string | null;
  /** Takes type-to-focus keys and the composer and branch toolbar chords. */
  readonly composerRef: ComposerHandleRef;
  readonly branchToolbarRef: { readonly current: BranchToolbarHandle | null };
  readonly closeThreadFind: () => void;
  readonly commands: ChatShortcutCommands;
  /** Handles commands not in `commands`, such as project scripts. */
  readonly fallback: (command: KeybindingCommand) => ChatShortcutHandler | undefined;
}

/**
 * The chat's keyboard shortcuts, plus Escape closing thread find, for the window that shows the
 * chat: a thread pop-out and the main window never take each other's keys. Listeners attach
 * once; the effect events read the latest input, so handlers act on the current render.
 */
export function useChatShortcuts(input: ChatShortcutsInput) {
  const embedded = input.embedded === true;
  const view = useOwnerWindow();
  const composerElement = embedded ? (input.composerElement ?? null) : null;
  // Resolve the binding during capture, but let inner Escape handlers dismiss first.
  const pendingStops = useRef(new WeakSet<KeyboardEvent>());
  const deferEscapeStop = (event: KeyboardEvent, owner: Document) => {
    if (event.key !== "Escape") return false;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      owner.querySelector(ESCAPE_LAYER_SELECTOR) ||
      input.getShortcutContext(event.target).modelPickerOpen
    )
      return true;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    pendingStops.current.add(event);
    return true;
  };
  const findStepRef = useRef<((delta: 1 | -1) => void) | null>(null);
  const handleFindShortcut = (event: KeyboardEvent) => {
    if (!event.metaKey && !event.ctrlKey) return false;
    const step = findStepFromShortcut(event);
    const target = isElementOfAnyWindow(event.target) ? event.target : null;
    if (step !== null && !input.threadFindActive) {
      // Other find bars (terminal, preview, Markdown, PDF) handle Mod+(Shift+)G before chat chords.
      return eventPathContainsSelector(event, FIND_BAR);
    }
    if (step === null && !isUseSelectionForFindShortcut(event)) return false;

    const doc = view.document;
    const context = input.getShortcutContext(event.target);
    const inBar = target?.closest("[data-thread-find-bar]");
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      context.terminalFocus ||
      context.previewFocus ||
      context.modelPickerOpen ||
      doc.querySelector(OPEN_LAYER) ||
      (!inBar &&
        eventPathContainsSelector(
          event,
          `${FIND_BAR}, [role="searchbox"], input[type="search"]`,
        )) ||
      (context.editableFocus && (step === null || (!inBar && !context.composerFocus)))
    ) {
      // Only step shortcuts must bypass the branch picker. Cmd+E can have a custom binding.
      return step !== null;
    }

    if (step !== null) {
      findStepRef.current?.(step);
    } else {
      if (!input.threadFindKey) return false;
      // Unfiltered, so commands handled by other listeners also keep the key.
      const boundCommand = resolveChatShortcutCommand(
        event,
        input.keybindings,
        input.scriptKeybindings,
        { context },
      );
      if (boundCommand !== null) return false;
      const query = selectedThreadFindQuery(doc, input.threadFindKey);
      if (!query) return false;
      setThreadFindSelection(input.threadFindKey, query);
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (isElementOfAnyWindow(event.target) && event.target.closest("[data-keybinding-capture]")) {
      return;
    }
    const doc = eventDocument(event);
    const { keybindings } = input;
    if (preventRepeatedTerminalCloseShortcut(event, keybindings)) {
      event.stopPropagation();
      return;
    }
    if (input.threadFindActive && event.key === "Escape") return;
    if (isTerminalCloseConfirmPending(view) && preventTerminalCloseShortcut(event, keybindings)) {
      event.stopPropagation();
      return;
    }
    if (!input.enabled || isCommandPaletteOpen(view)) return;
    const inSideChatPane = sideChatOwnerFor(event.target) !== null;
    if (!inSideChatPane && handleFindShortcut(event)) return;
    const terminalFocusOwner = getTerminalFocusOwner(doc);
    if (event.defaultPrevented && terminalFocusOwner === null) return;
    let cachedShortcutContext: ReturnType<ChatShortcutsInput["getShortcutContext"]> | undefined;
    const getShortcutContext = () => {
      if (cachedShortcutContext === undefined) {
        cachedShortcutContext = input.getShortcutContext(event.target);
      }
      return cachedShortcutContext;
    };

    if (!inSideChatPane && shouldTypeToFocusComposer(event)) {
      const shortcutContext = getShortcutContext();
      const claimsCiteSelection =
        (event.view?.document ?? document).querySelector(
          '[data-assistant-cite-action="enabled"]',
        ) !== null &&
        resolveShortcutCommand(event, keybindings, { context: shortcutContext }) ===
          "chat.citeSelection";
      if (
        !claimsCiteSelection &&
        !shortcutContext.terminalFocus &&
        !shortcutContext.previewFocus &&
        !shortcutContext.modelPickerOpen &&
        input.composerRef.current?.insertTextAtEnd(event.key) === true
      ) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const command = resolveChatShortcutCommand(event, keybindings, input.scriptKeybindings, {
      matchCommand: (candidate) =>
        inSideChatPane
          ? SIDE_CHAT_PANE_COMMANDS.has(candidate)
          : input.commands[candidate] !== undefined ||
            COMPOSER_SHORTCUT_COMMANDS.has(candidate) ||
            input.fallback(candidate) !== undefined,
      readContext: getShortcutContext,
    });
    if (!command || (inSideChatPane && !SIDE_CHAT_PANE_COMMANDS.has(command))) return;
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    if (
      (COMPOSER_SHORTCUT_COMMANDS.has(command) || command === "composer.cycleHost") &&
      isComposerBehindModal(doc, { embedded: false })
    )
      return;
    const isBlockedByOpenLayer =
      command === "chat.find" ||
      command === "rightPanel.close" ||
      command === "rightPanel.toggle" ||
      command === "rightPanel.toggleMaximized" ||
      command === "terminal.toggle" ||
      command === "diff.toggle" ||
      command === "threadPanel.toggle";
    if (isBlockedByOpenLayer) {
      const selector =
        command === "threadPanel.toggle" || command === "chat.find"
          ? OPEN_LAYER_EXCEPT_THREAD_DETAILS
          : OPEN_LAYER;
      if (doc.querySelector(selector)) return;
    }
    if (command === "thread.stop" && deferEscapeStop(event, doc)) return;
    const run =
      input.commands[command] ??
      composerShortcutCommands(input.composerRef, input.branchToolbarRef)[command] ??
      input.fallback(command);
    if (!run) return;
    if (!inSideChatPane) popupOwners.delete(doc);
    const handled = run({ event, terminalFocusOwner });
    if (
      handled === false &&
      (terminalFocusOwner === null ||
        (command !== "terminal.previous" && command !== "terminal.next"))
    )
      return;
    event.preventDefault();
    event.stopPropagation();
  });
  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      (!embedded && !input.enabled) ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      isCommandPaletteOpen(view) ||
      (sideChatOwnerFor(event.target) !== null) !== embedded
    )
      return;
    if (input.threadFindActive) {
      if (!threadFindTakesEscape(input.getShortcutContext(event.target))) return;
      // The narrow right panel sheet closes on Escape and ignores defaultPrevented.
      event.preventDefault();
      event.stopPropagation();
      input.closeThreadFind();
      return;
    }
    const owner = eventDocument(event);
    if (!pendingStops.current.delete(event) || owner.querySelector(ESCAPE_LAYER_SELECTOR)) return;
    const run = input.commands["thread.stop"];
    const terminalFocusOwner = getTerminalFocusOwner(owner);
    if (!run || run({ event, terminalFocusOwner }) === false) return;
    popupOwners.delete(owner);
    event.preventDefault();
    event.stopPropagation();
  });
  const handleSideChatShortcut = useEffectEvent((event: KeyboardEvent, pane: HTMLElement) => {
    if (event.defaultPrevented || isCommandPaletteOpen(view)) return;
    if (sideChatOwnerFor(event.target) !== pane || !isSideChatCommandTarget(event.target)) return;
    if (handleFindShortcut(event)) return;
    const command = resolveChatShortcutCommand(event, input.keybindings, input.scriptKeybindings, {
      matchCommand: (candidate) =>
        SIDE_CHAT_OWN_COMMANDS.has(candidate) || COMPOSER_SHORTCUT_COMMANDS.has(candidate),
      readContext: () => input.getShortcutContext(event.target),
    });
    if (
      command === "chat.find" &&
      pane.ownerDocument.querySelector(OPEN_LAYER_EXCEPT_THREAD_DETAILS)
    )
      return;
    let run: ChatShortcutHandler | undefined;
    if (command && SIDE_CHAT_OWN_COMMANDS.has(command)) run = input.commands[command];
    else if (
      command &&
      (isInsideComposerFloatingLayer(event.target) ||
        (event.target instanceof Node && composerElement?.contains(event.target)))
    ) {
      if (isComposerBehindModal(pane.ownerDocument, { embedded: true })) return;
      run = composerShortcutCommands(input.composerRef, input.branchToolbarRef)[command];
    }
    if (!run || run({ event, terminalFocusOwner: null }) === false) return;
    event.preventDefault();
    event.stopPropagation();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches window capture shortcut/popup-owner listeners and pane/window bubble find-dismissal listeners
  useEffect(() => {
    const pane = embedded
      ? (composerElement?.closest<HTMLElement>("[data-side-chat-pane]") ?? null)
      : null;
    const target: Pick<HTMLElement, "addEventListener" | "removeEventListener"> | null = embedded
      ? pane
      : view;
    if (!target) return;
    const paneWindow = view;
    const hasPaneInWindow = () =>
      [...embeddedPanes].some((other) => other.ownerDocument.defaultView === paneWindow);
    if (pane) {
      if (!hasPaneInWindow()) {
        paneWindow.addEventListener("focusin", onPopupOwnerEvent, true);
        paneWindow.addEventListener("pointerdown", onPopupOwnerEvent, true);
      }
      embeddedPanes.add(pane);
      trackPopupOwner(paneWindow.document.activeElement);
    }
    const onKeyDownCapture = (event: KeyboardEvent) =>
      pane ? handleSideChatShortcut(event, pane) : handleShortcut(event);
    const onKeyDown = (event: KeyboardEvent) => handleEscape(event);
    paneWindow.addEventListener("keydown", onKeyDownCapture, true);
    target.addEventListener("keydown", onKeyDown);
    return () => {
      paneWindow.removeEventListener("keydown", onKeyDownCapture, true);
      target.removeEventListener("keydown", onKeyDown);
      if (pane) {
        embeddedPanes.delete(pane);
        if (popupOwners.get(pane.ownerDocument) === pane) popupOwners.delete(pane.ownerDocument);
        if (!hasPaneInWindow()) {
          paneWindow.removeEventListener("focusin", onPopupOwnerEvent, true);
          paneWindow.removeEventListener("pointerdown", onPopupOwnerEvent, true);
        }
      }
    };
  }, [composerElement, embedded, view]);
  const readShortcutSource = useEffectEvent(() => ({
    context: input.getShortcutContext(view.document.activeElement),
    scriptKeybindings: input.scriptKeybindings,
    handles: (command: KeybindingCommand) =>
      COMPOSER_SHORTCUT_COMMANDS.has(command) ||
      (embedded
        ? SIDE_CHAT_PANE_COMMANDS.has(command) || SIDE_CHAT_OWN_COMMANDS.has(command)
        : input.commands[command] !== undefined || input.fallback(command) !== undefined),
  }));
  const inMainWindow = view === window && (embedded || input.enabled);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The shortcut sheet is drawn at the app root and asks the chat on screen for its context when it opens.
  useEffect(() => {
    if (!inMainWindow) return;
    const pane = composerElement?.closest("[data-side-chat-pane]");
    if (embedded && !pane) return;
    return registerChatShortcutSource(
      pane ? () => sideChatOwnerFor(document.activeElement) === pane : null,
      () => readShortcutSource(),
    );
  }, [composerElement, embedded, inMainWindow]);
  return findStepRef;
}
