import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { resolveChatShortcutCommand, type ShortcutMatchContext } from "../../keybindings";
import { isTerminalCloseConfirmPending } from "../../lib/terminalCloseConfirm";
import {
  preventRepeatedTerminalCloseShortcut,
  preventTerminalCloseShortcut,
} from "../../lib/terminalCloseShortcut";
import { getTerminalFocusOwner, type TerminalFocusOwner } from "../../lib/terminalFocus";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { isInsideKeybindingCapture } from "../../shortcuts/dispatcher";
import { hasOpenShortcutLayer, isRightPanelShortcut } from "../../shortcuts/shortcutLayers";
import { sideChatShortcutOwner } from "../../shortcuts/sideChatScope";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { isInsideComposerFloatingLayer } from "./composerEventScope";
import { shouldTypeToFocusComposer } from "./composerFocusRedirect";
import { composerShortcutCommands } from "./composerShortcuts";

/** Returning false lets the key through, except for cycling while a terminal owns focus. */
type ChatShortcutHandler = (context: {
  readonly event: KeyboardEvent;
  readonly terminalFocusOwner: TerminalFocusOwner | null;
}) => boolean | void;

export type ChatShortcutCommands = Partial<Record<KeybindingCommand, ChatShortcutHandler>>;

const SIDE_CHAT_OWN_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "chat.find",
  "thread.steerQueuedMessage",
  "thread.editQueuedMessage",
]);

// Commands that act behind the open layer, so they wait until it closes.
const LAYER_BLOCKED_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "chat.find",
  "terminal.toggle",
  "thread.settle",
  "thread.pin",
  "thread.regenerateTitle",
]);

// The chat's own composer popups don't hold these back; Escape and thread changes wait for any popup.
const COMPOSER_POPUP_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "chat.find",
  "terminal.toggle",
]);

function isBlockedByLayer(command: KeybindingCommand, event: KeyboardEvent, embedded: boolean) {
  const rightPanel = isRightPanelShortcut(command);
  const escapeStop = command === "thread.stop" && event.key === "Escape";
  if (!rightPanel && !escapeStop && !LAYER_BLOCKED_COMMANDS.has(command)) return false;
  return hasOpenShortcutLayer({
    allowRightPanel: embedded || rightPanel || command === "terminal.toggle",
    composerTarget: COMPOSER_POPUP_COMMANDS.has(command) || rightPanel ? event.target : undefined,
  });
}

interface ChatShortcutsInput {
  readonly enabled: boolean;
  /**
   * A side chat inside another chat handles its pane's find and queue, composer chords, and
   * portalled composer popups via a capture listener on `window`, while keeping Escape find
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
  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (isInsideKeybindingCapture(event.target)) {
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
    const inSideChatPane = sideChatShortcutOwner(event.target) !== undefined;
    const terminalFocusOwner = getTerminalFocusOwner();
    if (event.defaultPrevented && terminalFocusOwner === null) return;
    const shortcutContext = input.getShortcutContext(event.target);

    if (
      !inSideChatPane &&
      !shortcutContext.terminalFocus &&
      !shortcutContext.modelPickerOpen &&
      shouldTypeToFocusComposer(event) &&
      input.composerRef.current?.insertTextAtEnd(event.key) === true
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const command = resolveChatShortcutCommand(event, keybindings, input.scriptKeybindings, {
      context: shortcutContext,
    });
    if (!command || (inSideChatPane && !isRightPanelShortcut(command))) return;
    const run =
      input.commands[command] ??
      composerShortcutCommands(input.composerRef, input.branchToolbarRef)[command] ??
      input.fallback(command);
    if (!run || isBlockedByLayer(command, event, false)) return;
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
  const dismissFind = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      !input.threadFindActive ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      isCommandPaletteOpen() ||
      (sideChatShortcutOwner(event.target) !== undefined) !== embedded ||
      hasOpenShortcutLayer({ allowRightPanel: embedded })
    )
      return;
    const context = input.getShortcutContext(event.target);
    if (context.terminalFocus || context.previewFocus || context.modelPickerOpen) return;
    // The narrow right panel sheet closes on Escape and ignores defaultPrevented.
    event.preventDefault();
    event.stopPropagation();
    input.closeThreadFind();
  });
  const handleSideChatShortcut = useEffectEvent((event: KeyboardEvent, owner: string) => {
    if (event.defaultPrevented || isInsideKeybindingCapture(event.target) || isCommandPaletteOpen())
      return;
    if (sideChatShortcutOwner(event.target) !== owner) return;
    const command = resolveChatShortcutCommand(event, input.keybindings, input.scriptKeybindings, {
      context: input.getShortcutContext(event.target),
    });
    if (!command) return;
    let run: ChatShortcutHandler | undefined;
    if (SIDE_CHAT_OWN_COMMANDS.has(command)) run = input.commands[command];
    else if (
      isInsideComposerFloatingLayer(event.target) ||
      (event.target instanceof Node && composerElement?.contains(event.target))
    ) {
      run = composerShortcutCommands(input.composerRef, input.branchToolbarRef)[command];
    }
    if (
      !run ||
      isBlockedByLayer(command, event, true) ||
      run({ event, terminalFocusOwner: null }) === false
    )
      return;
    event.preventDefault();
    event.stopPropagation();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches capture shortcuts and bubble find dismissal
  useEffect(() => {
    const pane = embedded
      ? (composerElement?.closest<HTMLElement>("[data-side-chat-pane]") ?? null)
      : null;
    const target: Pick<HTMLElement, "addEventListener" | "removeEventListener"> | null = embedded
      ? pane
      : window;
    if (!target) return;
    const owner = sideChatShortcutOwner(pane);
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (owner !== undefined) handleSideChatShortcut(event, owner);
      else if (!embedded) handleShortcut(event);
    };
    const onKeyDown = (event: KeyboardEvent) => dismissFind(event);
    window.addEventListener("keydown", onKeyDownCapture, true);
    target.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      target.removeEventListener("keydown", onKeyDown);
    };
  }, [composerElement, embedded]);
}
