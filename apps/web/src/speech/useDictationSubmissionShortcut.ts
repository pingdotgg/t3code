import { useEffect, useRef } from "react";

import { isElementOfAnyWindow, useOwnerWindow } from "../lib/ownerWindow";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { isInSideChatPane } from "../lib/sideChatPane";
import { isPreviewFocused } from "../lib/previewFocus";
import { shouldRedirectInputToComposer } from "../components/chat/composerFocusRedirect";

/** The focused editor handles its own keys, including Enter in a mention menu. */
export function useDictationSubmissionShortcut(input: {
  enabled: boolean;
  onKeyDown(event: KeyboardEvent): void;
}) {
  const view = useOwnerWindow();
  const latest = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed inputs to the window keydown listener
  useEffect(() => {
    latest.current = input;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown when the unfocused composer can submit
  useEffect(() => {
    if (!input.enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isCommandPaletteOpen(view)) return;
      const target = event.target;
      if (!isElementOfAnyWindow(target)) return;
      if (target.closest("[data-keybinding-capture]")) return;
      if (isInSideChatPane(target)) return;
      if (getTerminalFocusOwner(view.document) !== null || isPreviewFocused(view.document)) return;
      // Focus parked on the chat itself (timeline or body) belongs to the composer.
      if (!shouldRedirectInputToComposer(event)) return;
      latest.current.onKeyDown(event);
    };
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [input.enabled, view]);
}
