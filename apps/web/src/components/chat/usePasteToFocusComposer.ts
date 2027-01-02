import { shouldPasteToFocusComposer, shouldRedirectInputToComposer } from "./composerFocusRedirect";
import { isPasteAsTextShortcut } from "@t3tools/client-runtime/text-paste";
import { useEffect, useRef } from "react";
import { isMacPlatform } from "../../lib/utils";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { isPreviewFocused } from "../../lib/previewFocus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerHandleRef } from "../../composerHandleContext";

const PASTE_AS_TEXT_ARM_MS = 1_000;

export interface PasteAsTextArm {
  until: number;
  event: KeyboardEvent | null;
}

export function armPasteAsTextShortcut(
  arm: { current: PasteAsTextArm | null },
  event: KeyboardEvent | null,
): void {
  const next: PasteAsTextArm = { until: Date.now() + PASTE_AS_TEXT_ARM_MS, event };
  arm.current = next;
  if (event === null) return;
  // Keep the event until consumption or expiry so late listeners (across native-input
  // microtask checkpoints) still update defaultPrevented before the check runs.
  setTimeout(() => {
    if (arm.current === next) arm.current = null;
  }, PASTE_AS_TEXT_ARM_MS);
}

export function consumePasteAsTextShortcut(arm: { current: PasteAsTextArm | null }): boolean {
  const current = arm.current;
  arm.current = null;
  return current !== null && Date.now() <= current.until && !current.event?.defaultPrevented;
}

/**
 * Paste-to-focus: the resting composer blurs on a click into the timeline, so a paste that
 * follows has no editable target and would be dropped. This sends it to the composer instead.
 */
export function usePasteToFocusComposer(
  activeThreadId: ThreadId | null,
  composerRef: ComposerHandleRef,
) {
  const pasteAsTextShortcutRef = useRef<PasteAsTextArm | null>(null);
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches window keydown and paste capture listeners that route stray pastes into the composer
  useEffect(() => {
    if (!activeThreadId) return;
    const keyHandler = (event: KeyboardEvent) => {
      if (
        shouldRedirectInputToComposer(event) &&
        isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))
      ) {
        armPasteAsTextShortcut(pasteAsTextShortcutRef, event);
      }
    };
    const handler = (event: ClipboardEvent) => {
      // Consumed by any paste, routed or not, so it cannot leak into the next one.
      const bypassAutoAttachment = consumePasteAsTextShortcut(pasteAsTextShortcutRef);
      if (isCommandPaletteOpen(view) || isInSideChatPane(event.target)) return;
      if (getTerminalFocusOwner(view.document) !== null || isPreviewFocused(view.document)) return;
      if (composerRef.current?.isModelPickerOpen()) return;
      const clipboardData = event.clipboardData;
      if (clipboardData === null || !shouldPasteToFocusComposer(event)) return;
      if (
        composerRef.current?.pasteTextAtEnd(clipboardData, {
          bypassAutoAttachment,
          trusted: event.isTrusted,
        })
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    view.addEventListener("keydown", keyHandler);
    view.addEventListener("paste", handler, true);
    return () => {
      view.removeEventListener("keydown", keyHandler);
      view.removeEventListener("paste", handler, true);
    };
  }, [activeThreadId, composerRef, view]);
}
