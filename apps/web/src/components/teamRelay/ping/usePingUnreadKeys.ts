import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useEffect, useEffectEvent, type RefObject } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { resolveShortcutCommand } from "~/keybindings";
import { PING_SHORTCUT_COMMANDS } from "./pingShortcutCommands";

const OVERLAYS =
  '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-slot$="popup"]';

/** Something open that closes on Escape: a dialog, a menu, a picker or the thread drawer. */
function isOverlayOpen(doc: Document, root: HTMLElement | null) {
  if (root?.querySelector("aside")) return true;
  return [...doc.querySelectorAll(OVERLAYS)].some(
    (node) => !node.closest('[data-slot^="toast"]') && node.checkVisibility(),
  );
}

/**
 * The keys for the previous and next unread conversation and for marking everything read, while
 * this Ping pane has focus. `enabled` is the `shortcuts` flag.
 */
export function usePingUnreadKeys({
  enabled,
  keybindings,
  root,
  onStep,
  onMarkAllRead,
}: {
  readonly enabled: boolean;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly root: RefObject<HTMLElement | null>;
  readonly onStep: (step: 1 | -1) => void;
  readonly onMarkAllRead: () => void;
}) {
  const step = useEffectEvent(onStep);
  const markAllRead = useEffectEvent(onMarkAllRead);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window key listeners, as the page's own shortcuts are
  useEffect(() => {
    if (!enabled) return;
    const view = root.current?.ownerDocument.defaultView ?? window;
    let marking: KeyboardEvent | null = null;
    const onCapture = (event: KeyboardEvent) => {
      marking = null;
      if (event.defaultPrevented || event.isComposing || isCommandPaletteOpen()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (candidate) => PING_SHORTCUT_COMMANDS.has(candidate),
        readContext: () => ({ terminalFocus: false, previewFocus: false, messagingFocus: true }),
      });
      if (command === null || !PING_SHORTCUT_COMMANDS.has(command)) return;
      if (command === "messaging.markAllRead") {
        // A sidebar search clears on Escape, and an overlay may be gone by the time this bubbles.
        if (
          !(event.target instanceof HTMLInputElement) &&
          !isOverlayOpen(view.document, root.current)
        )
          marking = event;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      step(command === "messaging.previousUnread" ? -1 : 1);
    };
    const onBubble = (event: KeyboardEvent) => {
      if (marking !== event || event.defaultPrevented) return;
      event.preventDefault();
      markAllRead();
    };
    view.addEventListener("keydown", onCapture, true);
    view.addEventListener("keydown", onBubble);
    return () => {
      view.removeEventListener("keydown", onCapture, true);
      view.removeEventListener("keydown", onBubble);
    };
  }, [enabled, keybindings, root]);
}
