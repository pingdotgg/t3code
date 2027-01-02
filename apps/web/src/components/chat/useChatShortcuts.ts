import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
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
import { isElementOfAnyWindow, isNodeOfAnyWindow } from "../../lib/ownerWindow";
import { isTerminalCloseConfirmPending } from "../../lib/terminalCloseConfirm";
import {
  preventRepeatedTerminalCloseShortcut,
  preventTerminalCloseShortcut,
} from "../../lib/terminalCloseShortcut";
import { getTerminalFocusOwner, type TerminalFocusOwner } from "../../lib/terminalFocus";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { isInsideComposerFloatingLayer } from "./composerEventScope";
import { setThreadFindSelection } from "./threadFindStore";
import {
  ESCAPE_LAYER_SELECTOR,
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
  "thread.previousTurn",
  "thread.nextTurn",
]);
/** Commands that would act behind a menu or dialog. */
const OPEN_LAYER_BLOCKED_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "rightPanel.close",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "terminal.toggle",
  "diff.toggle",
  "threadPanel.toggle",
]);
// The narrow right panel renders as a sheet-popup, so it must not block closing itself.
const OPEN_LAYER = `:is(${TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR}):not([data-slot="sheet-popup"])`;
const OPEN_LAYER_EXCEPT_THREAD_DETAILS = `${OPEN_LAYER}:not([data-slot="popover-popup"][data-workspace-area="details"])`;

function isBlockedByOpenLayer(command: KeybindingCommand, doc: Document = document): boolean {
  if (!OPEN_LAYER_BLOCKED_COMMANDS.has(command)) return false;
  const selector = command === "threadPanel.toggle" ? OPEN_LAYER_EXCEPT_THREAD_DETAILS : OPEN_LAYER;
  return doc.querySelector(selector) !== null;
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

// Composer popups portal out of the side chat pane, so DOM ancestry cannot name their chat;
// the embedded pane that last took focus or a pointer press owns them instead.
let popupOwner: Element | null = null;
const embeddedPanesByWin = new WeakMap<Window, Set<Element>>();
const embeddedPanes = new Set<Element>();

function trackPopupOwner(target: EventTarget | null) {
  if (
    !isElementOfAnyWindow(target) ||
    isInsideComposerFloatingLayer(target) ||
    target.hasAttribute("data-base-ui-focus-guard")
  )
    return;
  const pane = target.closest("[data-side-chat-pane]");
  popupOwner = pane && embeddedPanes.has(pane) ? pane : null;
}

const onPopupOwnerEvent = (event: Event) => trackPopupOwner(event.target);

function sideChatOwnerFor(target: EventTarget | null): Element | null {
  if (!isElementOfAnyWindow(target)) return null;
  const pane = target.closest("[data-side-chat-pane]");
  if (pane) return pane;
  return isInsideComposerFloatingLayer(target) &&
    popupOwner?.isConnected &&
    popupOwner.closest("[inert]") === null
    ? popupOwner
    : null;
}

interface ChatShortcutsInput {
  readonly enabled: boolean;
  /**
   * A side chat inside another chat handles its pane's find, composer chords, and portalled
   * composer popups via a capture listener on `window`, while keeping Escape find dismissal
   * on its pane and leaving non-composer window shortcuts to the outer chat.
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
 * The chat's window keyboard shortcuts, plus Escape closing thread find.
 * Listeners attach once; the effect events read the latest input, so handlers
 * act on the current render without re-registering on every change.
 */
export function useChatShortcuts(input: ChatShortcutsInput) {
  const embedded = input.embedded === true;
  const composerElement = embedded ? (input.composerElement ?? null) : null;
  // Resolve the binding during capture, but let inner Escape handlers dismiss first.
  const pendingStops = useRef(new WeakSet<KeyboardEvent>());
  const deferEscapeStop = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return false;
    const doc = event.view?.document ?? document;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      doc.querySelector(ESCAPE_LAYER_SELECTOR) ||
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
    const step = input.threadFindActive ? findStepFromShortcut(event) : null;
    if (step === null && !isUseSelectionForFindShortcut(event)) return false;

    const target = isElementOfAnyWindow(event.target) ? event.target : null;
    const doc = target?.ownerDocument ?? event.view?.document ?? document;
    const context = input.getShortcutContext(event.target);
    const inBar = target?.closest("[data-thread-find-bar]");
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      context.terminalFocus ||
      context.previewFocus ||
      context.modelPickerOpen ||
      doc.querySelector(ESCAPE_LAYER_SELECTOR) ||
      (!inBar && target?.closest('[role="search"], [role="searchbox"], input[type="search"]')) ||
      (context.editableFocus && (step === null || (!inBar && !context.composerFocus)))
    ) {
      // Only step shortcuts must bypass the branch picker. Cmd+E can have a custom binding.
      return step !== null;
    }

    if (step !== null) {
      findStepRef.current?.(step);
    } else {
      if (!input.threadFindKey) return false;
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
    const { keybindings } = input;
    if (preventRepeatedTerminalCloseShortcut(event, keybindings)) {
      event.stopPropagation();
      return;
    }
    if (input.threadFindActive && event.key === "Escape") return;
    if (isTerminalCloseConfirmPending() && preventTerminalCloseShortcut(event, keybindings)) {
      event.stopPropagation();
      return;
    }
    if (!input.enabled || isCommandPaletteOpen()) return;
    const inSideChatPane = sideChatOwnerFor(event.target) !== null;
    if (!inSideChatPane && handleFindShortcut(event)) return;
    const terminalFocusOwner = getTerminalFocusOwner();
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
    if (isBlockedByOpenLayer(command)) return;
    if (command === "thread.stop" && deferEscapeStop(event)) return;
    const run =
      input.commands[command] ??
      composerShortcutCommands(input.composerRef, input.branchToolbarRef)[command] ??
      input.fallback(command);
    if (!run) return;
    if (!inSideChatPane) popupOwner = null;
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
      isCommandPaletteOpen() ||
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
    if (
      !pendingStops.current.delete(event) ||
      (event.view?.document ?? document).querySelector(ESCAPE_LAYER_SELECTOR)
    )
      return;
    const run = input.commands["thread.stop"];
    const terminalFocusOwner = getTerminalFocusOwner();
    if (!run || run({ event, terminalFocusOwner }) === false) return;
    popupOwner = null;
    event.preventDefault();
    event.stopPropagation();
  });
  const handleSideChatShortcut = useEffectEvent((event: KeyboardEvent, pane: HTMLElement) => {
    if (event.defaultPrevented || isCommandPaletteOpen()) return;
    if (sideChatOwnerFor(event.target) !== pane) return;
    if (handleFindShortcut(event)) return;
    const command = resolveChatShortcutCommand(event, input.keybindings, input.scriptKeybindings, {
      matchCommand: (candidate) =>
        SIDE_CHAT_OWN_COMMANDS.has(candidate) || COMPOSER_SHORTCUT_COMMANDS.has(candidate),
      readContext: () => input.getShortcutContext(event.target),
    });
    let run: ChatShortcutHandler | undefined;
    if (command && SIDE_CHAT_OWN_COMMANDS.has(command)) run = input.commands[command];
    else if (
      command &&
      (isInsideComposerFloatingLayer(event.target) ||
        (isNodeOfAnyWindow(event.target) && composerElement?.contains(event.target)))
    ) {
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
    const ownerDoc = pane?.ownerDocument ?? document;
    const ownerWin = ownerDoc.defaultView ?? window;
    const target: Pick<HTMLElement, "addEventListener" | "removeEventListener"> | null = embedded
      ? pane
      : ownerWin;
    if (!target) return;
    if (pane) {
      let winPanes = embeddedPanesByWin.get(ownerWin);
      if (!winPanes) {
        winPanes = new Set();
        embeddedPanesByWin.set(ownerWin, winPanes);
        ownerWin.addEventListener("focusin", onPopupOwnerEvent, true);
        ownerWin.addEventListener("pointerdown", onPopupOwnerEvent, true);
      }
      winPanes.add(pane);
      embeddedPanes.add(pane);
      trackPopupOwner(ownerDoc.activeElement);
    }
    const onKeyDownCapture = (event: KeyboardEvent) =>
      pane ? handleSideChatShortcut(event, pane) : handleShortcut(event);
    const onKeyDown = (event: KeyboardEvent) => handleEscape(event);
    ownerWin.addEventListener("keydown", onKeyDownCapture, true);
    target.addEventListener("keydown", onKeyDown);
    return () => {
      ownerWin.removeEventListener("keydown", onKeyDownCapture, true);
      target.removeEventListener("keydown", onKeyDown);
      if (pane) {
        embeddedPanes.delete(pane);
        if (popupOwner === pane) popupOwner = null;
        const winPanes = embeddedPanesByWin.get(ownerWin);
        if (winPanes) {
          winPanes.delete(pane);
          if (winPanes.size === 0) {
            embeddedPanesByWin.delete(ownerWin);
            ownerWin.removeEventListener("focusin", onPopupOwnerEvent, true);
            ownerWin.removeEventListener("pointerdown", onPopupOwnerEvent, true);
          }
        }
      }
    };
  }, [composerElement, embedded]);
  return findStepRef;
}
